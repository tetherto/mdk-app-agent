'use strict'

const { config, logger, onReady } = require('@tetherto/mdk-gateway/plugin')
const { createAgent } = require('@tetherto/mdk-agent')
const { downloadModel, resolveModelId } = require('./model-download')

// One agent per gateway: the handle owns the provider and MCP connections,
// sessions are cheap and hang off it. The create promise is cached so
// concurrent requests share one agent; a failed create clears the cache so
// the next request retries.
let agent = null
let startedAt = null

let status = {
  state: 'idle',
  model: null,
  progress: null,
  downloadedBytes: null,
  totalBytes: null,
  elapsedMs: 0,
  error: null
}

function isManagedQvac (provider) {
  if (!provider || provider.kind !== 'qvac') return false
  const mode = provider.mode ?? (provider.baseURL ? 'external' : 'managed')
  return mode === 'managed'
}

function normalizeAgentConfig (agentCfg) {
  const provider = agentCfg.provider
  if (!isManagedQvac(provider)) return agentCfg
  const resolvedModel = resolveModelId(provider.model) || provider.model
  return {
    ...agentCfg,
    provider: {
      ...provider,
      model: resolvedModel
    }
  }
}

function setStatus (patch) {
  status = { ...status, ...patch }
}

function getStatus () {
  const active = status.state === 'downloading' || status.state === 'loading'
  return {
    ...status,
    elapsedMs: active && startedAt !== null ? Date.now() - startedAt : status.elapsedMs
  }
}

// Start the model as soon as the app runtime is serving instead of waiting
// for the first chat session. Failures are logged and clear the cache so a
// later request can retry once the environment is ready.
if (typeof onReady === 'function') {
  onReady(() => {
    if (!config.agent) return
    getAgent().catch(() => {})
  })
}

async function getAgent () {
  if (!config.agent) throw unavailable('config.agent missing')
  if (!agent) agent = createOnce()
  return agent
}

async function createOnce () {
  // config.agent.factory is the test seam: production configs are JSON and
  // can never carry a function, so real gateways always hit createAgent.
  const makeAgent = config.agent.factory || createAgent
  const provider = config.agent.provider
  const modelId = resolveModelId(provider?.model) || provider?.model || null
  startedAt = Date.now()
  let created
  try {
    // Pre-fetch in managed mode via @qvac/sdk so GET /agent/status can report
    // download progress; qvac serve then reuses the cached file immediately.
    // Runs in its own try/catch so a pre-fetch error never blocks managed mode
    // from downloading or starting the model on its own.
    // Skipped when a test factory is injected without an explicit downloadModel seam.
    const fetcher = config.agent.downloadModel || (!config.agent.factory && isManagedQvac(provider) ? downloadModel : null)
    if (fetcher && modelId) {
      setStatus({ state: 'downloading', model: modelId, progress: 0, downloadedBytes: 0, totalBytes: null, elapsedMs: 0, error: null })
      try {
        const dl = await fetcher(provider.model, {
          onProgress: ({ progress, downloadedBytes, totalBytes }) => {
            setStatus({ progress, downloadedBytes, totalBytes })
          }
        })
        if (dl && dl.skipped) {
          logger.debug('agent model pre-fetch skipped (%s); managed mode will fetch on demand', dl.reason)
        }
      } catch (err) {
        logger.warn('agent model pre-fetch failed (%s); falling back to managed mode startup', err.message)
      }
    }

    setStatus({ state: 'loading', model: modelId, progress: null, downloadedBytes: null, totalBytes: null, error: null })
    created = await makeAgent(normalizeAgentConfig(config.agent))
    if (typeof created?.waitReady === 'function') {
      await created.waitReady({
        onWait: (attempt, elapsedMs) => logger.info('agent model loading (attempt %d, %ds elapsed)', attempt, Math.round(elapsedMs / 1000)),
        onWarning: (warning) => logger.warn('agent provider warning: %s', warning)
      })
    }
  } catch (err) {
    if (created && typeof created.close === 'function') {
      created.close().catch(() => {})
    }
    agent = null
    setStatus({ state: 'error', progress: null, elapsedMs: Date.now() - startedAt, error: err.message })
    logger.error('agent create failed: %s', err.message)
    throw unavailable(err.message)
  }
  setStatus({ state: 'ready', model: created?.provider?.modelId || modelId, progress: null, elapsedMs: Date.now() - startedAt, error: null })
  logToolAdmission(created)
  return created
}

// Tool admission is silent otherwise: under the default strictToolGating, MCP
// tools generated from app routes carry no agent contract and are skipped, so
// the agent starts cleanly and then cannot answer questions those routes cover.
// Say which tools were withheld and why, once, when the agent is created.
function logToolAdmission (created) {
  const admitted = created?.tools ?? []
  const skipped = created?.skipped ?? []
  logger.info('agent admitted %d MCP tool(s): %s', admitted.length, admitted.map(t => t.name).join(', ') || 'none')
  if (!skipped.length) return
  const reasons = skipped.map(s => `${s.name} (${s.reason})`).join(', ')
  logger.warn('agent skipped %d MCP tool(s): %s. Tools generated from app routes are not agent-enabled under the default strictToolGating; set agent.strictToolGating to false with agent.capability "mid" or higher to admit them', skipped.length, reasons)
}

function unavailable (msg) {
  return Object.assign(new Error(`ERR_AGENT_UNAVAILABLE: ${msg}`), { statusCode: 503 })
}

module.exports = { getAgent, getStatus }
