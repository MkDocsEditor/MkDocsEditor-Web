import pluginVitest from '@vitest/eslint-plugin'
import { defineConfigWithVueTs, vueTsConfigs } from '@vue/eslint-config-typescript'
import skipFormatting from 'eslint-config-prettier/flat'
import type { AST, Linter, Rule } from 'eslint'
import { globalIgnores } from 'eslint/config'
import pluginSonar from 'eslint-plugin-sonarjs'
import pluginVue from 'eslint-plugin-vue'
import pluginVueA11y from 'eslint-plugin-vuejs-accessibility'

/** Forbids imports from these parts of `src/`. */
function mayNotImport(...layers: string[]): Linter.RulesRecord {
  return {
    'no-restricted-imports': [
      'error',
      {
        patterns: layers.map((layer) => ({
          group: [`@/${layer}`, `@/${layer}/*`],
          message: `This layer may not depend on ${layer}: see "Code layout" in the README.`,
        })),
      },
    ],
  }
}

/** What `controlHasName` reads of an element of a template. */
interface TemplateElement {
  rawName: string
  startTag: {
    loc: AST.SourceLocation
    /** `label="…"` has its name in the key, `:label="…"` in the argument of the key. */
    attributes: { key: { name: string | object; argument?: { name?: string } | null } }[]
  }
}

/**
 * Names for screen readers on Vuetify's controls, which the accessibility plugin does not know: a
 * button with only an icon and every field. A tooltip or a placeholder is no name.
 */
const controlHasName: Rule.RuleModule = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      button: 'A button with only an icon needs an aria-label.',
      field: 'A field needs a label or an aria-label.',
    },
  },
  create(context) {
    const BUTTON = /^v-(btn|fab)$/
    const FIELD =
      /^v-(text-field|textarea|select|autocomplete|combobox|file-input|switch|checkbox|checkbox-btn|slider)$/
    return context.sourceCode.parserServices.defineTemplateBodyVisitor({
      VElement(element: TemplateElement) {
        const isButton = BUTTON.test(element.rawName)
        if (!isButton && !FIELD.test(element.rawName)) return
        const props = element.startTag.attributes.map(({ key }) =>
          typeof key.name === 'string' ? key.name : key.argument?.name,
        )
        if (props.includes('aria-label')) return
        if (isButton ? !props.includes('icon') : props.includes('label')) return
        context.report({ loc: element.startTag.loc, messageId: isButton ? 'button' : 'field' })
      },
    })
  },
}

const UI = ['components', 'views']

/** The layers, from the bottom up. Each one only uses those below it. */
const layers = [
  {
    name: 'api',
    files: ['src/api/**'],
    rules: mayNotImport('services', 'markdown', 'sync', 'stores', 'composables', 'editor', ...UI),
  },
  {
    name: 'services',
    files: ['src/services/**'],
    rules: mayNotImport('sync', 'stores', 'composables', 'editor', ...UI),
  },
  {
    // the renderer is also bundled on its own for the Android app
    name: 'markdown renderer',
    files: ['src/markdown/**/*.ts'],
    rules: mayNotImport('api', 'sync', 'stores', 'composables', 'editor', ...UI),
  },
  {
    name: 'sync',
    files: ['src/sync/**'],
    // account.ts is the one place that asks who is signed in
    ignores: ['src/sync/account.ts'],
    rules: mayNotImport('stores', 'composables', 'editor', ...UI),
  },
  { name: 'stores', files: ['src/stores/**'], rules: mayNotImport('composables', 'editor', ...UI) },
  { name: 'composables', files: ['src/composables/**'], rules: mayNotImport(...UI) },
  {
    name: 'components',
    files: ['src/components/**', 'src/editor/**'],
    rules: mayNotImport('views'),
  },
].map(({ name, files, ignores, rules }) => ({
  name: `app/layer-${name}`,
  files,
  // specs may set up whatever they need
  ignores: [...(ignores ?? []), '**/*.spec.ts'],
  rules,
}))

/** Lines of code: what explains the code does not count. */
const maxLines = (max: number): Linter.RulesRecord => ({
  'max-lines': ['error', { max, skipBlankLines: true, skipComments: true }],
})

/**
 * The files above the limit for all, each with a limit just above its size. Lower the number when
 * a part moves out, and remove the file once it is below the limit for all.
 */
const LARGE_FILES = {
  'src/editor/appearance.ts': 920,
  'src/editor/cursorGlide.ts': 680,
  // TODO: just above their sizes once the open branches that change them are merged
  'src/sync/automergeSession.ts': 1200,
  'src/sync/uploads.ts': 1050,
  'src/sync/rebase.ts': 600,
  'src/sync/localPages.ts': 800,
  'src/stores/uploads.ts': 720,
  'src/sync/automergeSession.spec.ts': 3000,
  'src/sync/uploads.spec.ts': 1750,
  'src/sync/localPages.spec.ts': 900,
  'src/sync/localPageSession.spec.ts': 750,
}

export default defineConfigWithVueTs(
  {
    name: 'app/files-to-lint',
    files: ['**/*.{vue,ts,mts,tsx}'],
  },

  globalIgnores([
    '**/dist/**',
    '**/dist-e2e/**',
    '**/dist-preview/**',
    '**/coverage/**',
    '**/playwright-report/**',
    '**/test-results/**',
    '.claude/**',
  ]),

  ...pluginVue.configs['flat/recommended'],
  ...pluginVueA11y.configs['flat/recommended'],
  vueTsConfigs.recommended,

  {
    // These two need the types of the whole project. A promise nobody waits for loses its error.
    name: 'app/promises',
    files: ['**/*.{vue,ts,mts,tsx}'],
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
    },
  },

  {
    // Rules beyond the recommended ones, for bugs and leftovers rather than style.
    name: 'app/vue',
    files: ['src/**/*.vue'],
    rules: {
      'vue/block-lang': ['error', { script: { lang: 'ts' } }],
      'vue/component-api-style': ['error', ['script-setup']],
      'vue/custom-event-name-casing': 'error',
      'vue/define-emits-declaration': 'error',
      'vue/define-props-declaration': 'error',
      'vue/html-button-has-type': 'error',
      'vue/no-duplicate-attr-inheritance': 'error',
      'vue/no-duplicate-class-names': 'error',
      'vue/no-empty-component-block': 'error',
      'vue/no-import-compiler-macros': 'error',
      'vue/no-props-shadow': 'error',
      'vue/no-ref-object-reactivity-loss': 'error',
      'vue/no-setup-props-reactivity-loss': 'error',
      'vue/no-static-inline-styles': 'error',
      // rel="noopener" is enough: the browser sends other sites only the address of the server
      'vue/no-template-target-blank': ['error', { allowReferrer: true }],
      // Vuetify's parts are registered by its Vite plugin, the router's by the router
      'vue/no-undef-components': ['error', { ignorePatterns: ['^v-', '^router-'] }],
      'vue/no-undef-directives': ['error', { ignore: ['tooltip'] }],
      'vue/no-unused-emit-declarations': 'error',
      'vue/no-unused-properties': 'error',
      'vue/no-unused-refs': 'error',
      'vue/no-use-v-else-with-v-for': 'error',
      'vue/no-useless-mustaches': 'error',
      'vue/no-useless-v-bind': 'error',
      'vue/prefer-true-attribute-shorthand': 'error',
      'vue/require-typed-ref': 'error',
    },
  },
  {
    name: 'app/accessibility',
    files: ['src/**/*.vue'],
    plugins: { app: { rules: { 'control-has-name': controlHasName } } },
    rules: {
      // Deprecated, and it wants every label both around its field and linked by id
      'vuejs-accessibility/label-has-for': 'off',
      // `autofocus` of Vuetify's fields: the first field of a dialog the user just opened
      'vuejs-accessibility/no-autofocus': ['error', { ignoreNonDOM: true }],
      // The videos and sounds are files of the wiki, which has no captions for them
      'vuejs-accessibility/media-has-caption': 'off',
      'vuejs-accessibility/no-aria-hidden-on-focusable': 'error',
      'vuejs-accessibility/no-role-presentation-on-focusable': 'error',
      'app/control-has-name': 'error',
    },
  },
  {
    // the pointer and keys only tell which pane the user scrolls
    name: 'app/accessibility-panes',
    files: ['src/views/DocumentView.vue'],
    rules: { 'vuejs-accessibility/no-static-element-interactions': 'off' },
  },
  {
    // The rendered page listens for its links and pictures: Enter on a link is a click too, and
    // the button to copy an SVG shows with the focus as well as with the pointer.
    name: 'app/accessibility-preview',
    files: ['src/markdown/MarkdownPreview.vue'],
    rules: {
      'vuejs-accessibility/click-events-have-key-events': 'off',
      'vuejs-accessibility/mouse-events-have-key-events': 'off',
      'vuejs-accessibility/no-static-element-interactions': 'off',
    },
  },

  {
    // A long text, also one somebody else wrote, must not hold up the browser. src/trim.ts helps.
    name: 'app/regular-expressions',
    files: ['src/**/*.{vue,ts}'],
    ignores: ['**/*.spec.ts'],
    plugins: { sonarjs: pluginSonar },
    rules: { 'sonarjs/super-linear-regex': 'error' },
  },

  {
    // The rules of sonarjs that find mistakes; most of its others are about style.
    name: 'app/mistakes',
    files: ['**/*.{vue,ts,mts,tsx}'],
    plugins: { sonarjs: pluginSonar },
    rules: {
      // Comparisons and branches
      'sonarjs/strings-comparison': 'error',
      'sonarjs/no-identical-expressions': 'error',
      'sonarjs/no-identical-conditions': 'error',
      'sonarjs/no-all-duplicated-branches': 'error',
      'sonarjs/no-collection-size-mischeck': 'error',
      // Values that are lost or wrong
      'sonarjs/no-ignored-return': 'error',
      'sonarjs/no-use-of-empty-return-value': 'error',
      'sonarjs/array-callback-without-return': 'error',
      'sonarjs/no-element-overwrite': 'error',
      'sonarjs/no-empty-collection': 'error',
      'sonarjs/no-unthrown-error': 'error',
      'sonarjs/no-useless-increment': 'error',
      'sonarjs/for-loop-increment-sign': 'error',
      'sonarjs/no-misleading-array-reverse': 'error',
      'sonarjs/no-globals-shadowing': 'error',
      'sonarjs/no-try-promise': 'error',
      // Regular expressions
      'sonarjs/stateful-regex': 'error',
      'sonarjs/existing-groups': 'error',
      'sonarjs/anchor-precedence': 'error',
      'sonarjs/empty-string-repetition': 'error',
      'sonarjs/no-empty-alternatives': 'error',
      // Tests
      'sonarjs/no-same-argument-assert': 'error',
      'sonarjs/no-incompatible-assertion-types': 'error',
      'sonarjs/async-test-assertions': 'error',
      'sonarjs/synchronous-exception-assertions': 'error',
      'sonarjs/no-exclusive-tests': 'error',
      'sonarjs/no-debug-commands-in-ui-tests': 'error',
      // Security
      'sonarjs/dompurify-unsafe-config': 'error',
      'sonarjs/post-message': 'error',
    },
  },
  {
    // TODO: remove once the open branches with changes in src/sync are merged (localPages.spec.ts)
    name: 'app/mistakes-sync',
    files: ['src/sync/**'],
    rules: { 'sonarjs/no-misleading-array-reverse': 'off' },
  },

  {
    ...pluginVitest.configs.recommended,
    files: ['src/**/__tests__/*', 'src/**/*.spec.ts'],
  },

  ...layers,

  // The size of files, blocks and functions: just above the largest of today.
  { name: 'app/size', files: ['src/**/*.ts'], rules: maxLines(550) },
  {
    name: 'app/size-tests',
    files: ['src/**/*.spec.ts', 'e2e/**/*.ts'],
    rules: maxLines(670),
  },
  ...Object.entries(LARGE_FILES).map(([file, max]) => ({
    name: `app/size-${file}`,
    files: [file],
    rules: maxLines(max),
  })),
  {
    name: 'app/size-components',
    files: ['src/**/*.vue'],
    rules: {
      'vue/max-lines-per-block': [
        'error',
        { script: 320, template: 250, style: 90, skipBlankLines: true },
      ],
    },
  },
  {
    name: 'app/size-large-components',
    files: ['src/views/DocumentView.vue', 'src/markdown/MarkdownPreview.vue'],
    rules: {
      'vue/max-lines-per-block': [
        'error',
        { script: 630, template: 340, style: 90, skipBlankLines: true },
      ],
    },
  },
  {
    name: 'app/size-functions',
    files: ['src/**/*.{vue,ts}'],
    // one function around all tests of a file; and files of the open branches
    ignores: ['**/*.spec.ts', 'src/sync/**', 'src/stores/uploads.ts', 'src/stores/localPages.ts'],
    rules: {
      'max-lines-per-function': ['error', { max: 230, skipBlankLines: true, skipComments: true }],
    },
  },

  {
    // The design system: see "Design" in the README.
    name: 'app/design',
    files: ['src/**/*.vue'],
    rules: {
      'vue/no-restricted-class': [
        'error',
        // the type scale of Vuetify 2 and 3: these classes do not exist any more and do nothing
        '/^text-(h[1-6]|subtitle-[12]|body-[12]|caption|overline|button)$/',
        // spacing is 4, 8, 16, 24 or 32 pixels
        '/^(m|p)[a-z]?-(3|5|7)$/',
        '/^ga-(3|5|7)$/',
      ],
      'vue/no-restricted-static-attribute': [
        'error',
        {
          key: 'variant',
          value: 'tonal',
          element: 'v-btn',
          message: 'Android has filled, outlined and text buttons.',
        },
        {
          key: 'size',
          value: 'large',
          element: 'v-btn',
          message: 'Buttons are the default size, or small in a row of a list.',
        },
      ],
      'vue/no-restricted-html-elements': [
        'error',
        { element: 'v-dialog', message: 'Use AppDialog, which has the widths of the app.' },
      ],
    },
  },
  {
    name: 'app/design-dialog',
    files: ['src/components/common/AppDialog.vue'],
    rules: { 'vue/no-restricted-html-elements': 'off' },
  },

  {
    name: 'app/e2e-fixtures',
    files: ['e2e/**/*.spec.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@playwright/test',
              importNames: ['test', 'expect'],
              message: "Import them from './fixtures', which closes the devices a test opened.",
            },
          ],
        },
      ],
    },
  },

  skipFormatting,
)
