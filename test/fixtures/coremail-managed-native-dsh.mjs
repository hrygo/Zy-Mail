import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

export const name = "coremail-managed-native-fixture";
export const inject = ["agents", "tools", "skills", "profileContext", "shellEnv", "sandboxPolicy"];

const unauthorized = { code: "MANAGED_GRANT_REQUIRED" };

export function apply(ctx) {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  ctx.effect(() => () => input.close());
  let owner, peer, mounted, previous;

  const dispatch = async (name, args, agent) => {
    const { results } = await ctx.tools.execute({
      agent, signal: AbortSignal.timeout(8000),
      calls: [{ type: "tool-call", id: randomUUID(), name, arguments: JSON.stringify(args) }],
    });
    assert.ok(results[0]?.result, "tool_dispatch");
    return results[0].result;
  };

  const skill = agent => ctx.skills.get("zy-mail", { scope: agent, cwd: process.cwd() });
  const steps = {
    async mount({ entry, config, withLifecycle = false }) {
      assert.equal(ctx.profileContext.name, config.owner.profile_id, "profile");
      if (!owner) {
        const meta = { cwd: process.cwd() };
        owner = (await ctx.agents.create({ sessionId: config.owner.session_id, meta })).agent;
        peer = (await ctx.agents.create({ sessionId: randomUUID(), meta })).agent;
        for (const agent of [owner, peer]) {
          agent.session.append("sandbox/mode", { mode: "workspace-write" });
          assert.equal(ctx.sandboxPolicy.resolve({ session: agent.session }).mode, "workspace-write", "sandbox");
        }
      }
      const { apply } = await import(pathToFileURL(entry).href);
      if (mounted) {
        previous = mounted;
        await previous.handle.dispose();
      }
      const controller = withLifecycle ? new AbortController() : undefined;
      const handle = await apply(ctx, config, controller && {
        signal: controller.signal, isActive: () => !controller.signal.aborted,
      });
      mounted = {
        handle, controller,
        status: ctx.tools.get("zymail_status", owner),
        cli: ctx.tools.get("zymail_cli", owner),
      };
      assert.ok(mounted.status && mounted.cli, "owner_tool_visibility");
      return { mount_id: handle.mount_id, client_url: handle.client_url };
    },
    async check({ mailbox, query }) {
      const { handle, status, cli } = mounted;
      const args = { action: "status", mount_id: handle.mount_id };
      for (const agent of [peer, undefined]) {
        assert.equal(ctx.tools.get("zymail_status", agent), undefined, "peer_status_visibility");
        assert.equal(ctx.tools.get("zymail_cli", agent), undefined, "peer_cli_visibility");
        assert.equal((await dispatch("zymail_status", {}, agent)).isError, true, "peer_status_dispatch");
        assert.equal((await dispatch("zymail_cli", args, agent)).isError, true, "peer_cli_dispatch");
        await assert.rejects(status.execute({}, { agent }), unauthorized, "peer_status_reference");
        await assert.rejects(cli.execute(args, { agent }), unauthorized, "peer_cli_reference");
      }
      assert.equal(await skill(peer), undefined, "peer_skill");
      const ownerSkill = await skill(owner);
      assert.match(ownerSkill?.content, new RegExp('mount_id: "' + handle.mount_id + '"'), "owner_skill");
      for (const agent of [owner, peer, undefined]) {
        const shell = ctx.shellEnv.collect({ agent });
        assert.equal(Object.hasOwn(shell, "DSH_ZYMAIL_NODE"), false, "shell_node");
        assert.equal(Object.hasOwn(shell, "DSH_ZYMAIL_CLI"), false, "shell_cli");
      }
      const state = await dispatch("zymail_status", {}, owner);
      assert.equal(state.isError, false, "owner_status_dispatch");
      assert.equal(state.value.mailbox, mailbox, "owner_mailbox_state");
      const result = await dispatch("zymail_cli", args, owner);
      assert.equal(result.isError, false, "owner_cli_dispatch");
      assert.equal(result.value.data.instance_id, state.value.instance_id, "owner_cli_instance");
      if (query) {
        const search = await dispatch("zymail_cli", { ...args, action: "search", query }, owner);
        assert.equal(search.isError, false, "owner_search_dispatch");
        assert.equal(search.value.data.matches[0]?.subject, query, "owner_search_result");
      }
      return { instance_id: state.value.instance_id };
    },
    async revoked() {
      const { status, cli, handle } = mounted;
      await assert.rejects(status.execute({}, { agent: owner }), unauthorized, "revoked_status");
      await assert.rejects(cli.execute({ action: "status", mount_id: handle.mount_id }, { agent: owner }), unauthorized, "revoked_cli");
    },
    async withdraw() {
      mounted.controller.abort();
      assert.equal(ctx.tools.get("zymail_status", owner), undefined, "withdrawn_status");
      assert.equal(ctx.tools.get("zymail_cli", owner), undefined, "withdrawn_cli");
      assert.equal(await skill(owner), undefined, "withdrawn_skill");
      await steps.revoked();
    },
    async stale({ foreignMount }) {
      const { cli } = mounted;
      const args = { action: "status", mount_id: previous.handle.mount_id };
      await assert.rejects(previous.status.execute({}, { agent: owner }), unauthorized, "previous_status");
      await assert.rejects(previous.cli.execute(args, { agent: owner }), unauthorized, "previous_cli");
      assert.equal((await dispatch("zymail_cli", args, owner)).isError, true, "previous_skill");
      assert.equal((await dispatch("zymail_cli", { ...args, mount_id: foreignMount }, owner)).isError, true, "other_profile_cli");
    },
    async unmount() {
      const { handle, status } = mounted;
      await handle.dispose();
      assert.equal(ctx.tools.get("zymail_status", owner), undefined, "removed_status");
      assert.equal(ctx.tools.get("zymail_cli", owner), undefined, "removed_cli");
      assert.equal(await skill(owner), undefined, "removed_skill");
      await assert.rejects(status.execute({}, { agent: owner }), unauthorized, "removed_reference");
    },
  };
  const reply = value => process.stdout.write("COREMAIL_FIXTURE " + JSON.stringify(value) + "\n");
  void (async () => {
    for await (const line of input) {
      const { step, input } = JSON.parse(line);
      try {
        reply({ step, value: await steps[step](input) ?? true });
      } catch (error) {
        const reason = /^[a-z][a-z_]+$/u.test(error?.message) ? error.message : error?.code ?? error?.name;
        reply({ step, error: reason });
      }
    }
  })();
}
