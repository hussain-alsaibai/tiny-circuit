'use strict';

const { CircuitBreaker, CircuitOpenError } = require('./circuit');

module.exports = { CircuitBreaker, CircuitOpenError };
module.exports.default = { CircuitBreaker, CircuitOpenError };
