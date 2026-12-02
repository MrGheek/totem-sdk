const R = '/Users/peter.cheek/Downloads/CRYSTAL_LABS/TOTEM/totem-sdk';
module.exports = {
  rootDir: '/private/var/folders/d4/flh9qcl16_zbfwndppbhkxq00000gn/T/opencode/omnia-audit',
  testEnvironment: 'node',
  testMatch: ['<rootDir>/r2-probe2.test.ts'],
  moduleFileExtensions: ['ts', 'js'],
  transform: {
    '^.+\\.ts$': [`${R}/node_modules/ts-jest`, {
      tsconfig: {
        module: 'CommonJS', moduleResolution: 'node', allowJs: true,
        lib: ['ES2022'], target: 'ES2022', esModuleInterop: true,
      },
      diagnostics: false,
    }],
  },
  moduleNameMapper: {
    '^@totemsdk/core$': `${R}/packages/core/src/index.ts`,
    '^@totemsdk/agent-policy$': `${R}/packages/agent-policy/src/index.ts`,
    '^@totemsdk/agent-policy/settlement$': `${R}/packages/agent-policy/src/settlement.ts`,
    '^@totemsdk/storage$': `${R}/packages/storage/src/index.ts`,
    '^@totemsdk/authority$': `${R}/packages/authority/src/index.ts`,
    '^@totemsdk/proof$': `${R}/packages/proof/src/index.ts`,
    '^@totemsdk/identity$': `${R}/packages/identity/src/index.ts`,
    '^@totemsdk/liquidity-bond$': `${R}/packages/liquidity-bond/src/index.ts`,
    '^@totemsdk/tx-builder$': `${R}/packages/tx-builder/src/index.ts`,
    '^@totemsdk/omnia$': `${R}/packages/omnia/src/index.ts`,
    '^@totemsdk/omnia-factory$': `${R}/packages/omnia-factory/src/index.ts`,
    '^@totemsdk/omnia-router$': `${R}/packages/omnia-router/src/index.ts`,
    '^@totemsdk/omnia-splice$': `${R}/packages/omnia-splice/src/index.ts`,
    '^@totemsdk/vtxo$': `${R}/packages/vtxo/src/index.ts`,
    '^@totemsdk/wots-lease$': `${R}/packages/wots-lease/src/index.ts`,
    '^@totemsdk/chain-provider$': `${R}/packages/chain-provider/src/index.ts`,
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },
};
