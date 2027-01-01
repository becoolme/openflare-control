// @ts-check
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import { existsSync } from 'node:fs';

// While pages are still being written, hide sidebar entries whose file does
// not exist yet so the dev server keeps working. `DOCS_STRICT=1 pnpm build`
// disables the filter so a missing page fails the build.
const strict = process.env.DOCS_STRICT === '1';
const exists = (slug) =>
  ['md', 'mdx'].some((ext) => existsSync(new URL(`./src/content/docs/${slug}.${ext}`, import.meta.url)));
const prune = (items) =>
  strict
    ? items
    : items
        .filter((i) => !i.slug || exists(i.slug))
        .map((i) => (i.items ? { ...i, items: prune(i.items) } : i))
        .filter((i) => !i.items || i.items.length > 0);

export default defineConfig({
  site: 'https://docs.openflare.app',
  integrations: [
    starlight({
      title: 'OpenFlare',
      description:
        'Self-hosted, Cloudflare Workers-compatible platform: Workers, KV, D1, R2, Durable Objects and more on your own infrastructure.',
      favicon: '/favicon.svg',
      logo: { light: './src/assets/logo-light.svg', dark: './src/assets/logo-dark.svg', alt: 'OpenFlare' },
      head: [
        { tag: 'link', attrs: { rel: 'icon', href: '/favicon.ico', sizes: 'any' } },
        { tag: 'link', attrs: { rel: 'apple-touch-icon', href: '/apple-touch-icon.png' } },
      ],
      social: [
        { icon: 'github', label: 'GitHub', href: 'https://github.com/becoolme/openflare-control' },
      ],
      editLink: { baseUrl: 'https://github.com/becoolme/openflare-control/edit/main/docs-site/' },
      lastUpdated: true,
      customCss: [
        '@fontsource-variable/inter',
        '@fontsource-variable/jetbrains-mono',
        './src/styles/theme.css',
      ],
      components: {
        Hero: './src/components/Hero.astro',
      },
      expressiveCode: {
        themes: ['github-dark-default', 'github-light-default'],
        styleOverrides: {
          borderRadius: '0.75rem',
          borderColor: 'var(--of-border)',
          codeFontFamily: 'var(--__sl-font-mono)',
          uiFontFamily: 'var(--__sl-font)',
          codeFontSize: '0.8125rem',
          codeLineHeight: '1.7',
          codePaddingBlock: '1rem',
          codePaddingInline: '1.25rem',
          frames: {
            shadowColor: 'transparent',
            frameBoxShadowCssValue: 'none',
            editorActiveTabIndicatorTopColor: 'var(--sl-color-accent)',
            terminalTitlebarDotsOpacity: '0.35',
            inlineButtonBorderOpacity: '0.25',
          },
        },
      },
      sidebar: prune([
        {
          label: 'Getting started',
          items: [
            { slug: 'getting-started/introduction' },
            { slug: 'getting-started/architecture' },
            { slug: 'getting-started/quickstart' },
          ],
        },
        { slug: 'reference/cli', label: 'CLI (of)' },
        { slug: 'reference/ofctl', label: 'Operator CLI (ofctl)' },
        {
          label: 'Migrate',
          items: [{ slug: 'migrate/from-cloudflare-workers' }],
        },
        {
          label: 'Deploy with Docker',
          items: [
            { slug: 'docker/overview' },
            { slug: 'docker/one-click-install' },
            { slug: 'docker/installer-options' },
            { slug: 'docker/dns-cloudflare' },
            { slug: 'docker/tls-certificates' },
            { slug: 'docker/git-push-deploy' },
            { slug: 'docker/manual-compose' },
            { slug: 'docker/configuration' },
            { slug: 'docker/services-and-ports' },
            { slug: 'docker/local-hostnames' },
          ],
        },
        {
          label: 'Build and run workers',
          items: [
            { slug: 'guides/console' },
            { slug: 'guides/console-setup' },
            { slug: 'guides/deploy-a-worker' },
            { slug: 'guides/worker-labels' },
            { slug: 'guides/local-development' },
            { slug: 'guides/bindings' },
            { slug: 'guides/r2-storage' },
            { slug: 'guides/containers', badge: { text: 'Experimental', variant: 'caution' } },
            { slug: 'guides/worker-tcp-routes', badge: { text: 'Labs', variant: 'caution' } },
            { slug: 'guides/management-api' },
            { slug: 'guides/extensions' },
          ],
        },
        {
          label: 'Operations',
          items: [
            { slug: 'operations/health-monitoring' },
            { slug: 'operations/upgrades' },
            { slug: 'operations/features' },
            { slug: 'operations/backups' },
            { slug: 'operations/security' },
            { slug: 'operations/production-checklist' },
            { slug: 'operations/troubleshooting' },
          ],
        },
        {
          label: 'Reference',
          items: [
            { slug: 'reference/compatibility' },
            { slug: 'reference/limits' },
            { slug: 'reference/release-images' },
          ],
        },
        {
          label: 'Deploy on k3s',
          items: [{ slug: 'k3s/overview', badge: { text: 'Soon', variant: 'caution' } }],
        },
      ]),
    }),
  ],
});
