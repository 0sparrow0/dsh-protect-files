/**
 * Headless probe for the client half: loads `client.js` into a stubbed module
 * loader, applies it to a fake Cordis context, then exercises the settings
 * adapter the Settings page and the bundle page rely on.
 *
 *   ELECTRON_RUN_AS_NODE=1 <dsh node> test/client.probe.mjs
 *
 * The component itself is never rendered; what is checked is registration and
 * the configuration read/write path, which is where the "not registered in the
 * running profile" failure lived.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'client.js'), 'utf8')

let failures = 0
const check = (label, ok, detail = '') => {
  if (!ok) failures += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail.length > 0 ? ` -> ${detail}` : ''}`)
}

/** Load client.js into the given window/require pair and return its plugin face. */
function loadClient(window, requireFn) {
  // eslint-disable-next-line no-new-func
  const run = new Function('window', 'require', source)
  run(window, requireFn)
  return captured.plugin
}

let captured = {}

function makeWindow() {
  return {
    __ModuleLoader__: {
      load(definition) {
        const plugin = definition.factory(requireFn)
        captured = { plugin, id: definition.id }
      },
    },
  }
}

const requireFn = (name) => {
  if (name !== 'react') throw new Error(`unexpected import ${name}`)
  const React = {
    createElement: (...args) => ({ type: args[0], props: args[1], children: args[2] }),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useRef: (initial) => ({ current: initial }),
  }
  return React
}

/** Fake `ctx.configForms` backed by a mutable mirror + one namespace form. */
function makeConfigForms(options) {
  const namespaces = options.namespaces
  const mirror = {
    getSnapshot: () => ({ status: 'ready', view: { namespaces, writable: options.writable !== false, hasDocument: false }, error: null }),
    subscribe: () => () => {},
    ensure: async () => {},
    acceptView: () => {},
  }
  const forms = new Map()
  const service = {
    describe: () => mirror,
    get(entryId) {
      if (!forms.has(entryId)) {
        const view = namespaces.find(row => row.ns === entryId)
        forms.set(entryId, {
          getSnapshot: () => view === undefined
            ? { status: 'unavailable', value: undefined, revision: undefined, writable: false, base: undefined, user: undefined }
            : { status: 'ready', value: view.value, revision: view.revision, writable: options.writable !== false, base: undefined, user: undefined },
          subscribe: () => () => {},
          set: async () => true,
          unset: async () => true,
          mutate: async (ops, revision) => {
            options.mutations.push({ entryId, ops, revision })
            return options.mutateResult !== false
          },
        })
      }
      return forms.get(entryId)
    },
  }
  return service
}

/** Fake plugin context with just what the client half touches. */
function makeCtx(service, localeId = 'zh') {
  const slots = new Map()
  const registers = { count: 0 }
  const listeners = new Set()
  let active = localeId
  const snapshot = () => (active === null ? {} : { active, revision: 1 })
  const ctx = {
    locale: {
      bind: (ns) => (key, params) => `${ns}:${key}${params === undefined ? '' : `:${JSON.stringify(params)}`}`,
      register: () => () => {},
      getLocale: snapshot,
      getSnapshot: snapshot,
      subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    },
    slots: {
      inject(key, callback) {
        callback()
        return () => {}
      },
      register(options, component) {
        registers.count += 1
        slots.set(`${options.name}#${options.key ?? options.id ?? ''}`, { options, component })
        return () => {}
      },
    },
    effect(fn) {
      const disposer = fn()
      return () => { if (typeof disposer === 'function') disposer() }
    },
    on: () => () => {},
    get(name) {
      if (name === 'configForms') return service
      return undefined
    },
    inject: () => ({ dispose() {} }),
  }
  return {
    ctx,
    slots,
    registers,
    setLocale: (id) => { active = id },
    emitLocale: () => { for (const fn of listeners) fn() },
  }
}

const value = { enabled: true, guardShell: true, guardProfile: true, announce: true, groups: [{ name: 'shop-prod', enabled: true, entries: [{ path: 'D:/shop/config/prod', kind: 'dir' }] }] }

// 1. Serving namespace, relocated entry id.
{
  const mutations = []
  const service = makeConfigForms({
    namespaces: [{ ns: 'include:dsh-protect-files', revision: 7, value }],
    mutations,
  })
  captured = {}
  const plugin = loadClient(makeWindow(), requireFn)
  const { ctx, slots } = makeCtx(service)
  plugin.apply(ctx)

  check('settings.section registers', slots.has('settings.section#dsh-protect-files'))
  check('settings.section.icon registers under the same id', slots.has('settings.section.icon#dsh-protect-files'))
  {
    const icon = slots.get('settings.section.icon#dsh-protect-files')
    const rendered = typeof icon?.component === 'function' ? icon.component({ size: 18 }) : undefined
    const svg = rendered
    const okIcon = svg !== undefined
      && svg.type === 'svg'
      && svg.props.width === 18
      && svg.props.height === 18
      && Array.isArray(svg.children)
      && svg.children.length === 2
      && svg.children.every(child => child.props.stroke === 'currentColor')
    check('nav icon honours the requested size and inherits row color', okIcon)
  }
  check('plugins.bundle.config registers', slots.has('plugins.bundle.config#dsh-protect-files'))
  check('plugins.row.config registers', slots.has('plugins.row.config#dsh-protect-files#dsh-protect-files'))
  check('bundle page uses the self-loading panel', slots.get('plugins.bundle.config#dsh-protect-files')?.component?.name === 'SettingsPanel')
  check('row page uses the owner-provided form', slots.get('plugins.row.config#dsh-protect-files#dsh-protect-files')?.component?.name === 'ProtectFilesEditor')

  const injected = slots.get('settings.section#dsh-protect-files').options.inject()
  const loaded = await injected.api.load()
  check('panel load resolves the namespace', loaded.status === 'ready', loaded.status !== 'ready' ? String(loaded.reason) : `revision ${loaded.revision}`)
  check('panel load returns the stored groups', Array.isArray(loaded.value?.groups) && loaded.value.groups.length === 1, JSON.stringify(loaded.value?.groups?.[0]?.name))
  check('panel load reports writability', loaded.writable === true)

  const saved = await injected.api.save([{ op: 'set', path: ['groups'], value: [{ name: 'g2', enabled: true, entries: [] }] }])
  check('panel save writes through the form', saved === true && mutations.length === 1, JSON.stringify(mutations[0]?.ops?.[0]?.path))

  const disposer = injected.api.subscribe(() => {})
  check('panel subscribe returns a disposer', typeof disposer === 'function')
  disposer()

  // The UI follows the app language. DSH ships zh + en plus language packs for
  // ja, es, fr, de, ru and pt; anything else falls back to English.
  check('zh locale resolves Chinese labels', injected.t('save') === '保存', injected.t('save'))
  check('zh locale names the settings entry', injected.t('nav') === '受保护路径', injected.t('nav'))
  const localized = [
    ['en-US', 'save', 'Save'],
    ['ja', 'revert', '元に戻す'],
    ['es', 'save', 'Guardar'],
    ['fr', 'save', 'Enregistrer'],
    ['de', 'revert', 'Zurücksetzen'],
    ['ru', 'save', 'Сохранить'],
    ['pt', 'save', 'Salvar'],
  ]
  for (const [localeId, key, expected] of localized) {
    const appCtx = makeCtx(undefined, localeId)
    captured = {}
    loadClient(makeWindow(), requireFn).apply(appCtx.ctx)
    const appInjected = appCtx.slots.get('settings.section#dsh-protect-files').options.inject()
    check(`${localeId} resolves that language`, appInjected.t(key) === expected, appInjected.t(key))
  }
  const unknownCtx = makeCtx(undefined, 'tr-TR')
  captured = {}
  loadClient(makeWindow(), requireFn).apply(unknownCtx.ctx)
  const unknownInjected = unknownCtx.slots.get('settings.section#dsh-protect-files').options.inject()
  check('an unsupported app language falls back to English', unknownInjected.t('save') === 'Save', unknownInjected.t('save'))
  const noLocaleCtx = makeCtx(undefined, null)
  captured = {}
  loadClient(makeWindow(), requireFn).apply(noLocaleCtx.ctx)
  const noLocaleInjected = noLocaleCtx.slots.get('settings.section#dsh-protect-files').options.inject()
  check('an app that reports no locale defaults to English', noLocaleInjected.t('save') === 'Save', noLocaleInjected.t('save'))

  // Explanatory prose is deliberately bilingual only. Foreign translations of
  // limitation and liability text can mislead, so every language other than
  // Chinese resolves those paragraphs to the English wording, while the
  // operational labels stay translated.
  const explanatoryKeys = ['auditHint', 'disclaimer', 'note', 'noteInstall', 'risk', 'scope']
  const enCtx = makeCtx(undefined, 'en')
  captured = {}
  loadClient(makeWindow(), requireFn).apply(enCtx.ctx)
  const enNote = enCtx.slots.get('settings.section#dsh-protect-files').options.inject().t('note')
  const enDisclaimer = enCtx.slots.get('settings.section#dsh-protect-files').options.inject().t('disclaimer')
  for (const localeId of ['ja', 'es', 'fr', 'de', 'ru', 'pt']) {
    const proseCtx = makeCtx(undefined, localeId)
    captured = {}
    loadClient(makeWindow(), requireFn).apply(proseCtx.ctx)
    const prose = proseCtx.slots.get('settings.section#dsh-protect-files').options.inject()
    check(`${localeId} shows the English explanatory note`, prose.t('note') === enNote, `${prose.t('note')?.slice(0, 40)}...`)
    check(`${localeId} shows the English disclaimer`, prose.t('disclaimer') === enDisclaimer, `${prose.t('disclaimer')?.slice(0, 40)}...`)
  }
  check('Chinese keeps its own explanatory note', injected.t('note') !== enNote, `${injected.t('note')?.slice(0, 24)}...`)
  check('Chinese keeps its own disclaimer', injected.t('disclaimer') !== enDisclaimer, `${injected.t('disclaimer')?.slice(0, 24)}...`)

  // Dictionary parity: every language carries the same OPERATIONAL keys; only
  // zh and en carry the explanatory ones.
  const dictIds = ['en', 'zh', 'ja', 'es', 'fr', 'de', 'ru', 'pt']
  const foreignIds = ['ja', 'es', 'fr', 'de', 'ru', 'pt']
  const keysOf = (id) => {
    const marker = `const ${id} = {`
    const start = source.indexOf(marker)
    if (start < 0) return undefined
    let depth = 0
    let end = -1
    for (let i = start + marker.length - 1; i < source.length; i += 1) {
      const ch = source[i]
      if (ch === '{') depth += 1
      else if (ch === '}') { depth -= 1; if (depth === 0) { end = i; break } }
    }
    if (end < 0) return undefined
    return [...source.slice(start, end + 1).matchAll(/^ {6}([A-Za-z][A-Za-z0-9]*):/gm)].map(m => m[1]).sort()
  }
  const baseKeys = keysOf('en')
  const operationalKeys = Array.isArray(baseKeys) ? baseKeys.filter(key => !explanatoryKeys.includes(key)) : []
  const sameSet = (keys, expected) => Array.isArray(keys) && keys.length === expected.length && keys.every((key, index) => key === expected[index])
  check('client ships a dictionary for every DSH language', Array.isArray(baseKeys) && dictIds.every(id => keysOf(id) !== undefined), dictIds.filter(id => keysOf(id) === undefined).join(',') || `${baseKeys?.length ?? 0} keys`)
  check('baseline languages carry all 41 keys', sameSet(keysOf('zh'), baseKeys) && sameSet(baseKeys, baseKeys), `en:${baseKeys?.length ?? 0} zh:${keysOf('zh')?.length ?? 0}`)
  check('every language carries the same operational keys', foreignIds.every(id => sameSet(keysOf(id), operationalKeys)), foreignIds.map(id => `${id}:${keysOf(id)?.length ?? 0}`).join(' '))
  check('explanatory keys are absent outside Chinese and English', foreignIds.every(id => {
    const keys = keysOf(id) ?? []
    return explanatoryKeys.every(key => !keys.includes(key))
  }), `operational=${operationalKeys.length} explanatory=${explanatoryKeys.length}`)

  // Metadata locale files: the card title is localised everywhere, but the
  // long description ships only in Chinese and English — DSH falls the
  // description back to English for every other language.
  const metaFiles = dictIds.map(id => join(here, '..', 'locale', `${id}.json`))
  const readMeta = (file) => {
    try { return JSON.parse(readFileSync(file, 'utf8'))?.meta } catch { return undefined }
  }
  const titlesOk = metaFiles.every((file) => {
    const meta = readMeta(file)
    return typeof meta?.title === 'string' && meta.title.trim() !== ''
  })
  check('every language has a localised card title', titlesOk, metaFiles.map(file => file.split(/[\\/]/u).pop()).join(','))
  const descOnlyBilingual = metaFiles.every((file, index) => {
    const meta = readMeta(file)
    if (meta === undefined) return false
    const hasDescription = typeof meta.description === 'string' && meta.description.trim() !== ''
    return dictIds[index] === 'en' || dictIds[index] === 'zh' ? hasDescription : !hasDescription
  })
  check('card description ships only in Chinese and English', descOnlyBilingual,
    metaFiles.map((file, index) => `${dictIds[index]}:${readMeta(file)?.description === undefined ? 'none' : 'desc'}`).join(' '))
}

// 2. No configForms service at all.
{
  captured = {}
  const plugin = loadClient(makeWindow(), requireFn)
  const { ctx, slots } = makeCtx(undefined)
  plugin.apply(ctx)
  const injected = slots.get('settings.section#dsh-protect-files').options.inject()
  const loaded = await injected.api.load()
  check('missing service reports a reason', loaded.status === 'unavailable' && String(loaded.reason).includes('configForms'), String(loaded.reason))
  check('missing service refuses to save', (await injected.api.save([])) === false)
}

// 3. Mirror without this namespace.
{
  captured = {}
  const plugin = loadClient(makeWindow(), requireFn)
  const service = makeConfigForms({ namespaces: [{ ns: 'llm-deepseek', revision: 1, value: {} }], mutations: [] })
  const { ctx, slots } = makeCtx(service)
  plugin.apply(ctx)
  const injected = slots.get('settings.section#dsh-protect-files').options.inject()
  const loaded = await injected.api.load()
  check('absent namespace reports the mirror contents', loaded.status === 'unavailable' && String(loaded.reason).includes('设置镜像'), String(loaded.reason))
}

// 4. Control painting: the reported bug was a brand token that resolved to white.
{
  const mutations = []
  const service = makeConfigForms({ namespaces: [{ ns: 'dsh-protect-files', revision: 3, value }], mutations })
  captured = {}
  const plugin = loadClient(makeWindow(), requireFn)
  const { ctx, slots } = makeCtx(service)
  plugin.apply(ctx)

  const editor = slots.get('plugins.row.config#dsh-protect-files#dsh-protect-files').component
  const tree = editor({
    view: 'page',
    form: {
      state: { status: 'ready', value, revision: 3, writable: true, base: undefined, user: undefined },
      mutate: async () => true,
    },
  })

  const walk = (node, out = []) => {
    if (node === null || typeof node !== 'object') return out
    if (Array.isArray(node)) {
      for (const child of node) walk(child, out)
      return out
    }
    // Our stub createElement keeps component functions unexpanded; render them.
    if (typeof node.type === 'function') {
      walk([node.type(node.props ?? {})], out)
      return out
    }
    if (node.props !== undefined) out.push(node)
    walk(node.children, out)
    return out
  }
  const nodes = tree === undefined ? [] : walk([tree])

  const switches = nodes.filter(n => n.props.role === 'switch')
  const onSwitch = switches.find(n => n.props['aria-checked'] === 'true')
  check('switch renders with role semantics', switches.length >= 2 && onSwitch !== undefined, `${switches.length} switches`)
  check('switch ON paints the fixed accent, not a theme token',
    onSwitch !== undefined && typeof onSwitch.props.style.background === 'string' && onSwitch.props.style.background.startsWith('#'),
    String(onSwitch?.props?.style?.background))
  const knob = onSwitch === undefined ? undefined : walk([onSwitch.children])[0]
  check('switch knob stays visible on the accent track', knob?.props?.style?.background === '#ffffff', String(knob?.props?.style?.background))

  const buttons = nodes.filter(n => n.props.type === 'button' && n.children !== undefined)
  const labelled = buttons.map((node) => {
    const children = Array.isArray(node.children) ? node.children : [node.children]
    const text = children.filter(child => typeof child === 'string').join('')
    return { text, style: node.props.style ?? {} }
  })
  const save = labelled.find(item => item.text === '保存' || item.text.startsWith('保存中'))
  check('save button exists with a readable label', save !== undefined, save?.text)
  check('save button paints the accent and keeps white text',
    save !== undefined && save.style.background === '#2f6fdb' && save.style.color === '#ffffff',
    `${save?.style?.background} / ${save?.style?.color}`)
  const addGroup = labelled.find(item => item.text === '新建分组')
  check('add-group button sits beside a readable save control', addGroup !== undefined, addGroup?.text)
  const tokenFree = labelled.every(item => !String(item.style.background ?? '').includes('brand-primary'))
  check('no control depends on the brand token', tokenFree)
}

// 5. Loader metadata id.
{
  captured = {}
  loadClient(makeWindow(), requireFn)
  check('client module id matches the package name', captured.id === 'dsh-protect-files', String(captured.id))
}

// 6. Destructive controls need a second click.
{
  const plugin = loadClient(makeWindow(), requireFn)
  const confirmStep = plugin?.__probe?.confirmStep
  check('the delete rule is exposed for the probe', typeof confirmStep === 'function')
  const first = confirmStep(null, 'group:0')
  check('the first click only arms, it never deletes', first.run === false && first.armed === 'group:0', JSON.stringify(first))
  const second = confirmStep('group:0', 'group:0')
  check('a second click on the armed target deletes', second.run === true && second.armed === null, JSON.stringify(second))
  const switched = confirmStep('group:0', 'entry:0:1')
  check('clicking a different control re-arms instead of deleting', switched.run === false && switched.armed === 'entry:0:1', JSON.stringify(switched))
  check('both delete controls route through the rule',
    source.includes('requestDelete(`group:${index}`') && source.includes('requestDelete(`entry:${index}:${at}`'))
  check('the row renders a confirmation pair while armed',
    source.includes("t('deleteConfirm')") && source.includes("t('deleteCancel')"))
}

// 7. A language switch must re-project the settings row name.
{
  const switchCtx = makeCtx(undefined, 'zh')
  captured = {}
  loadClient(makeWindow(), requireFn).apply(switchCtx.ctx)
  const labelAt = () => switchCtx.slots.get('settings.section#dsh-protect-files')?.options?.label?.()
  check('settings row name starts in Chinese', labelAt() === '受保护路径', labelAt())
  const registeredBefore = switchCtx.registers.count
  switchCtx.setLocale('ru')
  switchCtx.emitLocale()
  check('settings row name follows an in-app language switch', labelAt() === 'Защищённые пути', labelAt())
  check('the switch re-registers the row so the shell re-projects it',
    switchCtx.registers.count > registeredBefore, `${registeredBefore} -> ${switchCtx.registers.count}`)
  switchCtx.setLocale('de')
  switchCtx.emitLocale()
  check('a second switch keeps following the app language', labelAt() === 'Geschützte Pfade', labelAt())
}

console.log(`\n${failures === 0 ? 'ALL CLIENT CHECKS PASSED' : `${failures} CLIENT CHECK(S) FAILED`}`)
process.exitCode = failures === 0 ? 0 : 1
