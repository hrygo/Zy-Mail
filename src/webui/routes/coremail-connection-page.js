export function coremailConnectionPage(nonce) {
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width, initial-scale=1">'
    + '<title>连接 Coremail</title>'
    + '<style>body{font:1rem/1.6 system-ui,sans-serif;margin:10vh auto;padding:0 1.25rem;max-width:32rem}'
    + 'button{font:inherit;padding:.45rem .7rem}</style>'
    + '<main><h1>连接 Coremail</h1><p id="profile"></p>'
    + '<p id="permission" hidden>允许这次宿主应用连接查看邮箱状态和搜索邮件摘要。</p>'
    + '<form id="identity" hidden><label>姓名 <input name="name" required autocomplete="name" maxlength="120"></label> '
    + '<label>工作邮箱 <input name="email" required type="email" autocomplete="email" maxlength="254"></label> '
    + '<button>保存</button></form><button id="login" hidden>登录 Coremail</button>'
    + '<button id="approve" hidden>允许连接</button><p id="status" role="status">正在读取连接请求…</p></main>'
    + '<script nonce="' + nonce + '">'
    + String.raw`
      const token = location.hash.slice(1);
      history.replaceState(null, "", location.pathname);
      const status = document.getElementById("status");
      const permission = document.getElementById("permission");
      const identity = document.getElementById("identity");
      const login = document.getElementById("login");
      const button = document.getElementById("approve");
      const send = async (path, data) => {
        const response = await fetch(path, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Zymail-UI": "1" },
          body: JSON.stringify(data),
        });
        if (!response.ok) throw Error("连接请求已结束。请回到宿主应用重新发起连接。");
        return response.json();
      };
      const prefix = "/api/coremail-connections/";
      const finish = () => {
        status.textContent = "已允许连接，可以返回宿主应用。";
        location.hash = "#coremail-done";
      };
      const display = setup => {
        document.getElementById("profile").textContent = "宿主应用配置：" + setup.profile;
        const ready = setup.identity_ready && !setup.login_required;
        permission.hidden = setup.connection_approved;
        identity.hidden = setup.identity_ready !== false;
        if (!identity.hidden && setup.identity_hint) {
          if (setup.identity_hint.name && !identity.elements.name.value) identity.elements.name.value = setup.identity_hint.name;
          if (setup.identity_hint.email && !identity.elements.email.value) identity.elements.email.value = setup.identity_hint.email;
        }
        login.textContent = setup.connection_approved ? "重新登录 Coremail" : "登录 Coremail";
        login.hidden = !setup.identity_ready || !setup.login_required;
        button.hidden = !ready || setup.connection_approved;
        if (ready && setup.connection_approved) finish();
        else status.textContent = setup.account_conflict ? "IAM 预填邮箱与当前企业账号不匹配，请核对后手动填写工作邮箱。" : setup.connection_approved && setup.login_required ? "Coremail 登录状态已失效，请重新登录以恢复连接。" : "";
      };
      (async () => {
        if (!/^[a-f0-9]{64}$/u.test(token)) throw Error("请在宿主应用打开连接请求。");
        await send("/api/local-session/bootstrap", { nonce: document.currentScript.nonce });
        display(await send(prefix + "setup", { token }));
      })().catch(error => { status.textContent = error.message; });

      identity.onsubmit = async event => {
        event.preventDefault();
        try { display(await send(prefix + "identity", { token, ...Object.fromEntries(new FormData(identity)) })); }
        catch (error) { status.textContent = error.message; }
      };
      login.onclick = async () => {
        login.disabled = true;
        status.textContent = "请在打开的 Coremail 页面完成登录。";
        try { display(await send(prefix + "login", { token })); }
        catch (error) { status.textContent = error.message; }
        finally { login.disabled = false; }
      };
      button.onclick = async () => {
        button.disabled = true;
        try {
          await send(prefix + "approve", { token });
          button.hidden = true;
          permission.hidden = true;
          finish();
        } catch (error) { status.textContent = error.message; }
      };
    ` + '</script></html>';
}
