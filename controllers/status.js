'use strict'

const { getStatus } = require('../lib/agent')

module.exports = async function agentStatus () {
  return getStatus()
}
