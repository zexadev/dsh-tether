// 插件的浏览器半边:往 dsh 设置弹窗的导航里加一页「手机远程」。
//
// 设置壳的导航就是 settings.section 这个插槽里的各项,每项对应一页,内容由注册的人自己画。
// 这一页的内容不在这里画:配对码、已配对的手机都在宿主注入的那段脚本里(index.js 的 tetherScript),
// 它把挂载函数放在 window.__DSH_TETHER_MOUNT__ 上——挂载时把节点交给它,卸载时跑它还回来的收场函数,
// 这样关掉设置之后倒计时和轮询都会停。
//
// 注册上了就立 __DSH_TETHER_SECTION_READY__ 并发 dsh-tether:section 事件,那段脚本据此不再往侧栏画按钮。
// 这个文件没被加载(dsh 没认出 dsh.client)时没有这两样,那段脚本等一会儿就退回侧栏按钮。
//
// 手机 App 里不注册:在手机上给手机配对没有意义,电脑列表是 App 自己的一页。
// 判据是 App 挂的标记,不是「在不在 iframe 里」——dsh 桌面版的界面同样跑在内嵌 frame 里。
window.__ModuleLoader__.load({
  id: 'dsh-plugin-tether',
  factory: (require) => {
    const React = require('react')

    const zhUi = () => /^zh/i.test(document.documentElement.lang || '')
    // 和 index.js 里 sectionLabel() 是同一对字:气泡的「带我去」按这个文字找导航项
    const navLabel = () => (zhUi() ? '手机远程' : 'Phone remote')

    // dsh 自己那套小图标的画法:16 视图框、1.3px 描边
    function PhoneGlyph(props) {
      const size = props && typeof props.size === 'number' ? props.size : 16
      return React.createElement('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, 'aria-hidden': true,
      },
      React.createElement('rect', { x: 5.15, y: 2.15, width: 5.7, height: 11.7, rx: 1.6 }),
      React.createElement('path', { d: 'M7.1 11.6h1.8', strokeLinecap: 'round' }))
    }

    function TetherSettingsPage() {
      const host = React.useRef(null)
      const [missing, setMissing] = React.useState(false)
      React.useEffect(() => {
        const node = host.current
        if (node === null) return undefined
        const mount = globalThis.__DSH_TETHER_MOUNT__
        if (typeof mount !== 'function') {
          // 注入的那段脚本没在(宿主那半边没起来):说清楚,别留一页空白
          setMissing(true)
          return undefined
        }
        const dispose = mount(node)
        return typeof dispose === 'function' ? () => { dispose(true) } : undefined
      }, [])
      if (missing) {
        return React.createElement('p', {
          'data-dsh-tether': 'settings-page',
          style: { margin: 0, fontSize: 14, lineHeight: '22px', color: 'var(--dsw-alias-label-tertiary)' },
        }, zhUi() ? '界面没有加载出来，重启 dsh 再试。' : 'The interface did not load. Restart dsh and try again.')
      }
      return React.createElement('div', { ref: host, 'data-dsh-tether': 'settings-host' })
    }

    function apply(ctx) {
      if (globalThis.__DSH_TETHER_APP__) return
      ctx.slots.inject('settings.section', () => {
        const dispose = ctx.slots.register({ name: 'settings.section', id: 'tether', order: 40, label: navLabel }, TetherSettingsPage)
        globalThis.__DSH_TETHER_SECTION_READY__ = true
        globalThis.dispatchEvent(new Event('dsh-tether:section'))
        return dispose
      })
      // 导航图标的插槽 0.2.3 才有;更早的版本里这条永远不跑,导航项用设置壳自己的默认图标
      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({ name: 'settings.section.icon', id: 'tether', label: navLabel }, PhoneGlyph))
    }

    return { name: 'dsh-plugin-tether', inject: ['slots'], apply }
  },
})
