import { BrandMark } from "../components/icons.tsx";

export function NeedLogin({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="boot">
      <div className="login-card" role="main">
        <BrandMark variant="context" size="lg" />
        <h1>需要登录</h1>
        <p>工作上下文看板仅在回环地址运行，请通过登录链接验证身份。</p>
        <ol className="steps-list">
          <li>
            确认已启动 <code>context serve</code>（令牌来自环境变量 <code>CONTEXT_HTTP_TOKEN</code> 或 <code>context.db</code> 的 <code>ctx_kv['server.token']</code>）
          </li>
          <li>
            打开登录链接（形如 <code>http://127.0.0.1:7880/login?token=…</code>）。如经 SSH 端口转发访问，请替换为本地转发地址与端口
          </li>
          <li>验证通过后会下发当前浏览器会话 Cookie（HttpOnly / SameSite=Lax）</li>
        </ol>
        <p className="muted small">链接里的令牌等同于密码，请不要分享。</p>
        <button className="btn btn-primary" onClick={onRetry}>
          我已登录，重试
        </button>
      </div>
    </div>
  );
}
