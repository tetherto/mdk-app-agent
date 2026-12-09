'use strict'

const { createRequire } = require('module')
const { pathToFileURL } = require('url')

// Mirrors MODEL_ALIASES in @tetherto/mdk-agent's src/provider.js (tetherto/mdk-prv#1070)
// because @tetherto/mdk-agent's package entry does not re-export it yet; remove this copy
// once @tetherto/mdk-agent exports MODEL_ALIASES or resolveModelId.
const MODEL_ALIASES = Object.freeze({
  'qwen3-4b': 'QWEN3_4B_INST_Q4_K_M'
})

function resolveModelId (model) {
  if (typeof model !== 'string') return null
  const trimmed = model.trim()
  if (!trimmed) return null
  return Object.hasOwn(MODEL_ALIASES, trimmed) ? MODEL_ALIASES[trimmed] : trimmed
}

// @qvac/sdk is a dependency of @qvac/cli (which lives in optionalDependencies).
// Resolving from @qvac/cli's package.json finds @qvac/sdk whether npm hoisted
// it to node_modules/@qvac/sdk or nested it under @qvac/cli/node_modules.
async function defaultLoadSdk () {
  const localRequire = createRequire(__filename)
  let sdkEntry
  try {
    sdkEntry = localRequire.resolve('@qvac/sdk')
  } catch {
    try {
      const cliPkg = localRequire.resolve('@qvac/cli/package.json')
      sdkEntry = createRequire(cliPkg).resolve('@qvac/sdk')
    } catch {
      return null
    }
  }
  return import(pathToFileURL(sdkEntry).href)
}

function normalizeProgress (p) {
  const percentage = Number.isFinite(p?.percentage) ? p.percentage : null
  const downloadedBytes = Number.isFinite(p?.downloaded) ? p.downloaded : null
  const totalBytes = Number.isFinite(p?.total) ? p.total : null
  let progress = null
  if (percentage !== null) {
    progress = Math.max(0, Math.min(1, percentage / 100))
  } else if (downloadedBytes !== null && totalBytes !== null && totalBytes > 0) {
    progress = Math.max(0, Math.min(1, downloadedBytes / totalBytes))
  }
  return { progress, downloadedBytes, totalBytes }
}

/**
 * Pre-fetch a QVAC model into the local ~/.qvac cache with byte-level progress.
 * Returns { skipped: true, reason } when @qvac/sdk is not installed (e.g.
 * --omit=optional), so callers can fall back cleanly.
 */
async function downloadModel (model, { onProgress, loadSdk = defaultLoadSdk } = {}) {
  const modelId = resolveModelId(model)
  if (!modelId) return { skipped: true, reason: 'missing_model' }

  const sdk = await loadSdk()
  if (!sdk || typeof sdk.downloadAsset !== 'function') {
    return { skipped: true, reason: 'sdk_unavailable', modelId }
  }

  const assetSrc = sdk[modelId] || modelId
  try {
    await sdk.downloadAsset({
      assetSrc,
      onProgress: (p) => {
        onProgress?.(normalizeProgress(p))
      }
    })
    return { skipped: false, modelId }
  } finally {
    if (typeof sdk.close === 'function') {
      await Promise.resolve(sdk.close()).catch(() => {})
    }
  }
}

module.exports = { MODEL_ALIASES, resolveModelId, downloadModel }
