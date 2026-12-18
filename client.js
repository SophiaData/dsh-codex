window.__ModuleLoader__.load({
  id: '@sophiadata-ai/dsh-codex/client',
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
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({ name: 'conversation.composer.dock', id: 'dsh-codex-native-cli', order: 10 }, NativeCliPanel))
      },
    }
  },
})
