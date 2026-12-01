// 在所有 frame 里跑(只对内嵌的 frame 起作用)。
//
// App 的界面每开一层压一条历史,dsh 界面装在其中一层(会话页)的 iframe 里。浏览器的前进后退是连着
// 子框架一起记的,而一个 iframe 只「登记」在它装进来那一刻的那条历史里:退回更早的条目(关掉会话页)
// 再压一条新的(又进会话页),新条目里就没有这个 iframe。这之后 dsh 界面自己再压历史(预览之类的),
// 按返回本该先退它那一条,实际退不到——实测(安卓 13,WebView 109)iframe 收不到 popstate,状态没变,
// 要再按一下,关掉的却是会话页。
//
// 办法:App 的界面每次退回到早先的条目,就发一条 dsh-tether:pin-history 进来,这里原地 replaceState 一下
// (状态、地址都不变,页面自己察觉不到),浏览器就把这个 frame 记进当前这条历史;往后从它压出来的新条目
// 里也就都有它。实测登记过之后,同样的操作 iframe 收得到 popstate。
;(function () {
  if (window === window.top) return
  window.addEventListener('message', function (event) {
    if (event.source !== window.parent || !event.data || event.data.type !== 'dsh-tether:pin-history') return
    try { history.replaceState(history.state, '') } catch (e) {}
    // dsh 界面里面要是还套着 frame(预览用的那种),一样传下去
    for (var i = 0; i < window.frames.length; i++) {
      try { window.frames[i].postMessage(event.data, '*') } catch (e) {}
    }
  })
})()
