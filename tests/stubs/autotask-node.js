// The autotask-node SDK is no longer a dependency: the service layer talks to
// the Autotask REST API directly (src/services/autotask-http.ts). Some older
// test files still call jest.mock('autotask-node', ...); jest.config.js maps
// the name here so those leftover mocks resolve. Nothing in src imports it.
module.exports = {};
