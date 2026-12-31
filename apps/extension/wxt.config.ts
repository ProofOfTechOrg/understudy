import { defineConfig } from 'wxt';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import nomix from './brands/nomix/brand.json';

interface DeploymentTargets {
  production: { origin: string; additionalServiceOrigins: string[] };
  staging: { origin: string; extensionPublicKey: string };
}

const deploymentTargets = JSON.parse(
  readFileSync(new URL('../../deployment-targets.json', import.meta.url), 'utf8'),
) as DeploymentTargets;
const PRODUCTION_ORIGIN = deploymentTargets.production.origin;
const STORE_SERVICE_ORIGINS = [
  PRODUCTION_ORIGIN,
  ...deploymentTargets.production.additionalServiceOrigins,
];
const STAGING_ORIGIN = deploymentTargets.staging.origin;
const STAGING_PUBLIC_KEY = deploymentTargets.staging.extensionPublicKey;

// The brand is an environment variable, not a WXT mode, because `publicDir`
// (the icons) is resolved once and cannot depend on the mode.
const BRAND = process.env.EXTENSION_BRAND ?? 'understudy';
if (BRAND !== 'understudy' && BRAND !== 'nomix') {
  throw new Error(`EXTENSION_BRAND must be "understudy" or "nomix", not "${BRAND}"`);
}
const NOMIX = BRAND === 'nomix';
const ICONS = {
  16: 'icon-16.png',
  32: 'icon-32.png',
  48: 'icon-48.png',
  128: 'icon-128.png',
};

export default defineConfig({
  srcDir: 'src',
  publicDir: NOMIX ? 'brands/nomix/public' : 'public',
  outDirTemplate: `${NOMIX ? 'nomix-' : ''}{{browser}}-mv{{manifestVersion}}{{modeSuffix}}`,
  zip: {
    artifactTemplate: `${NOMIX ? nomix.artifactName : 'understudyextension'}-{{version}}-{{browser}}-{{mode}}.zip`,
  },
  hooks: NOMIX
    ? {
        'build:publicAssets': (_wxt, files) => {
          files.push({
            absoluteSrc: fileURLToPath(
              new URL('./public/THIRD_PARTY_NOTICES.txt', import.meta.url),
            ),
            relativeDest: 'THIRD_PARTY_NOTICES.txt',
          });
        },
      }
    : {},
  modules: ['@wxt-dev/module-react'],
  alias: {
    '@understudy/protocol': fileURLToPath(
      new URL('../../packages/protocol/src/index.ts', import.meta.url),
    ),
  },
  manifest: ({ mode }) => {
    if (NOMIX) {
      // Every other mode opens internal controls and asks for all sites.
      if (mode !== 'store') throw new Error('the Nomix brand builds only in store mode');
      const serviceMatches = [`${nomix.serviceOrigin}/*`];
      return {
        name: nomix.name,
        description: nomix.description,
        minimum_chrome_version: '125',
        permissions: ['debugger', 'storage', 'alarms'],
        host_permissions: serviceMatches,
        externally_connectable: { matches: serviceMatches },
        icons: ICONS,
        action: { default_title: nomix.actionTitle },
        homepage_url: nomix.homepageUrl,
      };
    }
    const staging = mode === 'staging';
    const serviceOrigin = staging ? STAGING_ORIGIN : PRODUCTION_ORIGIN;
    const serviceMatches = (mode === 'store' ? STORE_SERVICE_ORIGINS : [serviceOrigin])
      .map((origin) => `${origin}/*`);
    return {
      name:
        mode === 'store'
          ? 'Understudy Beta'
          : staging
            ? 'Understudy Staging'
            : 'Understudy',
      description:
        'BETA: Pair Chrome with Understudy so your authorized AI client can operate tabs on sites you allow.',
      minimum_chrome_version: '125',
      permissions: ['debugger', 'storage', 'alarms'],
      host_permissions: mode === 'store' ? serviceMatches : ['<all_urls>'],
      externally_connectable: {
        matches: serviceMatches,
      },
      ...(staging ? { key: STAGING_PUBLIC_KEY } : {}),
      icons: ICONS,
      action: {
        default_title: 'Open Understudy',
      },
      homepage_url: `${serviceOrigin}/dashboard`,
    };
  },
  vite: ({ mode }) => ({
    plugins: NOMIX
      ? [
          {
            name: 'nomix-panel-document',
            transformIndexHtml: {
              order: 'pre' as const,
              handler: (html: string) =>
                html
                  .replace('<title>understudy</title>', `<title>${nomix.name}</title>`)
                  .replace('./style.css', './nomix/style.css')
                  .replace('./main.tsx', './nomix/main.tsx'),
            },
          },
        ]
      : [],
    define: {
      __NOMIX_BRAND__: JSON.stringify(NOMIX),
      __NOMIX_PANEL__: JSON.stringify({
        name: nomix.name,
        pairingPageUrl: nomix.pairingPageUrl,
        privacyUrl: nomix.privacyUrl,
        supportUrl: nomix.supportUrl,
      }),
      __UNDERSTUDY_STORE__: JSON.stringify(mode === 'store'),
      __UNDERSTUDY_ORIGIN_PINNED__: JSON.stringify(
        mode === 'store' || mode === 'staging',
      ),
      __UNDERSTUDY_SERVICE_ORIGIN__: JSON.stringify(
        NOMIX ? nomix.serviceOrigin : mode === 'staging' ? STAGING_ORIGIN : PRODUCTION_ORIGIN,
      ),
      // Vite treats a custom mode as development unless NODE_ENV is pinned,
      // which otherwise bundles React's development runtime into the store ZIP.
      ...(mode === 'store' || mode === 'staging'
        ? { 'process.env.NODE_ENV': JSON.stringify('production') }
        : {}),
    },
    oxc:
      mode === 'store' || mode === 'staging'
        ? {
            jsx: {
              development: false,
            },
          }
        : undefined,
  }),
});
