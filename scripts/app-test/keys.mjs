// 界面里用到的文案键,中英两份字典里是不是都有;字典里有没有没人用的。node scripts/app-test/keys.mjs
import { readFileSync } from 'node:fs'
import { ROOT } from './paths.mjs'
const i18n = readFileSync(ROOT + 'app/ui/i18n.js', 'utf8').replace(/\r\n/g, '\n')
const dict = (name) => {
  const start = i18n.indexOf('const ' + name + ' = {')
  if (start < 0) throw new Error('no dict ' + name)
  const end = i18n.indexOf('\n}', start)
  return new Set([...i18n.slice(start, end).matchAll(/'([\w.-]+)':/g)].map((x) => x[1]))
}
const zh = dict('zh'), en = dict('en')
const used = new Set()
const files = process.argv.slice(2).length ? process.argv.slice(2) : [ROOT + 'app/ui/index.html', ROOT + 'app/ui/main.js']
for (const f of files) {
  const src = readFileSync(f, 'utf8')
  for (const m of src.matchAll(/data-i18n(?:-ph|-value|-label)?="([\w.-]+)"/g)) used.add(m[1])
  for (const m of src.matchAll(/'([a-zA-Z]+\.[\w.-]+)'/g)) if (zh.has(m[1]) || en.has(m[1]) || /^(nav|hosts|status|session|local|common|pair|time|path|notify|keepAlive|update|settings|about|scan|intro|old)\./.test(m[1])) used.add(m[1])
}
// 拼出来的键(t('x.' + k) 这种)静态看不出来,下面这些是代码里拼的
for (const key of ['intro.tab-1', 'intro.tab-2', 'intro.tab-3']) used.add(key)
console.log('used', used.size, 'zh', zh.size, 'en', en.size)
console.log('missing zh:', [...used].filter((k) => !zh.has(k)).join(' ') || '-')
console.log('missing en:', [...used].filter((k) => !en.has(k)).join(' ') || '-')
console.log('zh only:', [...zh].filter((k) => !en.has(k)).join(' ') || '-', '| en only:', [...en].filter((k) => !zh.has(k)).join(' ') || '-')
console.log('unused:', [...zh].filter((k) => !used.has(k)).join(' ') || '-')
