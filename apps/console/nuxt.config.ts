import { fileURLToPath } from 'node:url'

const fromHere = (path: string) => fileURLToPath(new URL(path, import.meta.url))

// The console ships as a static SPA (`nuxi generate`) and as a Nuxt layer that
// a host product can `extends` to add its own routing prefix and branding.
export default defineNuxtConfig({
  compatibilityDate: '2026-11-01',
  ssr: false,
  // Not `public/`: server/main.mjs prefers `<console>/public` over the generated
  // output when it exists, so a source `public/` would shadow the built SPA.
  dir: { public: 'brand' },
  devtools: { enabled: false },
  telemetry: false,
  css: [fromHere('./app/assets/css/console.css'), fromHere('./app/assets/css/form-controls.css')],
  app: {
    head: {
      title: 'OpenFlare',
      htmlAttrs: { lang: 'en' },
      meta: [{ name: 'viewport', content: 'width=device-width, initial-scale=1' }],
      // Runs before first paint so a saved (or system) light theme never flashes dark.
      // The language script mirrors useI18n's resolution (saved choice, then a
      // Chinese browser language) so <html lang> is correct even before the
      // app bundle loads and binds it reactively through useHead.
      script: [
        {
          tagPosition: 'head',
          innerHTML:
            "try{var t=localStorage.getItem('openflare-theme');if(t!=='light'&&t!=='dark')t=matchMedia('(prefers-color-scheme: light)').matches?'light':'dark';document.documentElement.dataset.theme=t}catch(e){document.documentElement.dataset.theme='dark'}",
        },
        {
          tagPosition: 'head',
          innerHTML:
            "try{var l=null;try{l=localStorage.getItem('openflare-locale')}catch(e){}if(l!=='en'&&l!=='zh-CN'){var ls=navigator.languages&&navigator.languages.length?navigator.languages:[navigator.language];l=ls.some(function(x){return String(x).toLowerCase().indexOf('zh')===0})?'zh-CN':'en'}document.documentElement.lang=l}catch(e){document.documentElement.lang='en'}",
        },
      ],
      link: [
        { rel: 'icon', href: '/favicon.svg', type: 'image/svg+xml' },
        { rel: 'icon', href: '/favicon.ico', sizes: 'any' },
        { rel: 'apple-touch-icon', href: '/apple-touch-icon.png' },
        { rel: 'preconnect', href: 'https://fonts.googleapis.com' },
        { rel: 'preconnect', href: 'https://fonts.gstatic.com', crossorigin: '' },
        {
          rel: 'stylesheet',
          href: 'https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600;700&family=Geist+Mono:wght@400;500&display=swap',
        },
      ],
    },
  },
  // The design relies on browser whitespace semantics (inline gaps and
  // `white-space: pre` code blocks), so templates must not be condensed.
  vue: { compilerOptions: { whitespace: 'preserve' } },
  experimental: { typedPages: true },
  typescript: { strict: true, typeCheck: false },
})
