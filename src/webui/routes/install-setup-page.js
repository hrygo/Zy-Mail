export function installSetupPage(nonce) {
  return `<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Zy-Mail 邮箱设置</title>
<style>
  body { font: 1rem/1.55 system-ui, sans-serif; margin: 10vh auto; padding: 0 1.25rem; max-width: 34rem; }
  label { display: block; margin: .8rem 0; }
  input { display: block; box-sizing: border-box; width: 100%; }
  input, button { font: inherit; padding: .4rem .6rem; }
  button { margin: .5rem .5rem .5rem 0; }
</style>
<main>
  <h1>完成 Zy-Mail 邮箱设置</h1>
  <form id="identity" hidden>
    <label>姓名 <input name="name" maxlength="120" required autocomplete="name"></label>
    <label>工作邮箱 <input name="email" type="email" maxlength="254" required autocomplete="email"></label>
    <button>保存身份</button>
  </form>
  <button id="login" hidden>打开 Coremail 登录</button>
  <button id="finish" hidden>继续本机验收</button>
  <p id="status" role="status">正在读取本机安装状态…</p>
  <p><a href="/">打开工作台</a></p>
</main>
<script nonce="${nonce}">
  const request = async (url, body) => {
    const response = await fetch(url, {
      headers: { "Content-Type": "application/json", "X-Zymail-UI": "1" },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) })
    });
    if (!response.ok) throw Error("本机操作未完成，请刷新后重试。");
    return response.json();
  };
  const identity = document.getElementById("identity");
  const login = document.getElementById("login");
  const finish = document.getElementById("finish");
  const status = document.getElementById("status");
  let candidate;
  const refresh = async () => {
    const setup = await request("/api/install/setup");
    candidate = setup.candidate_id;
    identity.hidden = !candidate || setup.identity_ready;
    login.hidden = !candidate || !setup.identity_ready;
    finish.hidden = !candidate || !setup.identity_ready || !setup.session_ready;
    status.textContent = !candidate ? "没有待接续的安装作业。"
      : !setup.identity_ready ? "填写工作身份后，在 Coremail 页面完成邮箱登录。"
      : setup.session_ready ? "邮箱登录已保存，可以继续本机验收。"
      : "密码和二次验证只在打开的 Coremail 页输入。";
  };
  const run = async (button, action, after = refresh) => {
    button.disabled = true;
    try { await action(); await after(); }
    catch (error) { status.textContent = error.message; }
    finally { button.disabled = false; }
  };
  identity.onsubmit = (event) => {
    event.preventDefault();
    const body = Object.fromEntries(new FormData(identity));
    void run(identity.querySelector("button"), () => request("/api/install/setup/identity", body));
  };
  login.onclick = () => {
    status.textContent = "请在 Coremail 页面完成登录，然后返回此页。";
    void run(login, () => request("/api/install/setup/login", {}));
  };
  finish.onclick = () => void run(finish, () => request("/api/update/apply", { candidate_id: candidate }), () => {
    status.textContent = "本机验收已启动。服务重启后可在工作台查看结果。";
  });
  request("/api/local-session/bootstrap", { nonce: "${nonce}" }).then(refresh).catch((error) => {
    status.textContent = error.message;
  });
</script>
</html>`;
}
