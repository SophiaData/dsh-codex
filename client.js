window.__ModuleLoader__.load({
  id: '@sophiadata-ai/dsh-codex',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    function NativeCliPanel() {
      const [state, setState] = React.useState(null)
      React.useEffect(() => {
        let live = true
        fetch('/plugins/dsh-codex/capabilities').then(response => response.json()).then(value => { if (live) setState(value) }).catch(error => { if (live) setState({ capabilities: { error: String(error) } }) })
        return () => { live = false }
      }, [])
      const capabilities = state?.capabilities ?? {}
      const models = Array.isArray(capabilities.models) ? capabilities.models : []
      return h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', color: 'var(--dsw-alias-text-secondary)', fontSize: 12, padding: '4px 8px' } },
        h('strong', { style: { color: 'var(--dsw-alias-text-primary)' } }, 'Codex CLI'),
        capabilities.error ? h('span', null, `能力读取失败：${capabilities.error}`) : h('span', null, models.length > 0 ? `原生模型 ${models.length} 个` : '正在读取原生模型…'),
      )
    }
    return {
      inject: ['slots', 'sidebarRightTabs'],
      apply(ctx) {
        ctx.effect(() => ctx.sidebarRightTabs.register({ id: 'dsh-codex-native-cli', kind: 'dsh-codex-native-cli', priority: 'extension', title: () => 'Codex CLI' }), 'dsh-codex: native CLI tab')
        ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: 'dsh-codex-native-cli' }, NativeCliPanel))
      },
    }
  },
})
