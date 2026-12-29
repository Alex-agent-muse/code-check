// Fixture: duplicate constant with a different value.
const MAX_RETRIES = 5;
module.exports = { MAX_RETRIES };
const IGNORED_LIMIT = 1; // code-check-ignore constant-multi-define deliberate per-file limit
