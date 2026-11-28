import type { Config } from '@jest/types';

const config: Config.InitialOptions = {
  collectCoverage: true,
  coveragePathIgnorePatterns: [
    '/test/',
    '/node_modules/',
    'engine-default.js',
    'index.js',
    // The summary builder (git submodule), tested in its own repository.
    '/external/',
  ],
  coverageProvider: 'babel',
  coverageThreshold: {
    global: {
      branches: 100,
      functions: 100,
      lines: 100,
      statements: 100,
    },
  },
  // shex-to-summary is an ES module, which jest's CommonJS runtime cannot load: map it to its TypeScript source,
  // transpiled by ts-jest like the packages.
  moduleNameMapper: {
    '^shex_to_summary$': '<rootDir>/external/shex-to-summary/lib/index.ts',
  },
  moduleFileExtensions: [
    'ts',
    'js',
  ],
  testEnvironment: 'node',
  testMatch: [
    '<rootDir>/engines/*/test/**/*-test.ts',
    '<rootDir>/packages/*/test/**/*-test.ts',
  ],
  testPathIgnorePatterns: [
    // TODO: Remove this once solid-client-authn supports node 18.
    'QuerySparql-solid-test.ts',
  ],
  transform: {
    // Transpile-only due to isolatedModules in tsconfig.json; type checking is done by `yarn run test:types`
    '\\.ts$': 'ts-jest',
  },
  // The default test timeout is not enough for engine tests, but is enough for packages
  testTimeout: 20_000,
};

export default config;
