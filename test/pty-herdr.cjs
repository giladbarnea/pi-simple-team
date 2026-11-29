#!/usr/bin/env node
// The Herdr command boundary for Linux real-Pi tests. Each pane runs real interactive Pi under util-linux script.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const [group, action, paneId, command] = process.argv.slice(2);
const root = process.env.PI_TEST_PANE_STATE;
const pane = (id) => path.join(root, id);
const reply = (data) => console.log(JSON.stringify(data));

async function run() {
	if (group === "status") return reply({ server: { running: true, compatible: true } });
	if (group === "terminal") {
		const directory = pane(action);
		const { cwd, environment } = JSON.parse(fs.readFileSync(path.join(directory, "pane.json"), "utf8"));
		const settings = `stty cols 120 rows 40; exec ${paneId}`;
		const terminal = spawn("script", ["-qefc", settings, "/dev/null"], {
			cwd, env: environment, stdio: ["pipe", fs.openSync(path.join(directory, "terminal.log"), "w"), "ignore"],
		});
		terminal.on("exit", () => fs.writeFileSync(path.join(directory, "closed"), ""));
		return;
	}
	assert.equal(group, "pane");
	if (action === "split") {
		const args = process.argv.slice(4);
		const id = randomUUID();
		const directory = pane(id);
		fs.mkdirSync(directory);
		const environment = { ...process.env, HERDR_PANE_ID: id, TERM: "xterm-256color", PI_TEST_PANE_PID_FILE: path.join(directory, "pi.pid") };
		for (let index = 0; index < args.length; index += 1) {
			if (args[index] !== "--env") continue;
			const separator = args[index + 1].indexOf("=");
			environment[args[index + 1].slice(0, separator)] = args[index + 1].slice(separator + 1);
		}
		fs.writeFileSync(path.join(directory, "pane.json"), JSON.stringify({ environment, cwd: args[args.indexOf("--cwd") + 1] }));
		return reply({ result: { pane: { pane_id: id } } });
	}
	if (action === "run") {
		const runner = spawn(process.execPath, [__filename, "terminal", paneId, command], { detached: true, stdio: "ignore" });
		runner.unref();
	}
	if (action === "read") {
		assert.deepEqual(process.argv.slice(5), ["--source", "recent-unwrapped", "--lines", "20", "--format", "text"]);
		const output = fs.readFileSync(path.join(pane(paneId), "terminal.log"), "utf8");
		return process.stdout.write(output.trimEnd().split(/\r?\n/).slice(-20).join("\n"));
	}
	if (action === "close") {
		const directory = pane(paneId);
		const closed = path.join(directory, "closed");
		const pidFile = path.join(directory, "pi.pid");
		for (let attempt = 0; attempt < 100 && !fs.existsSync(closed) && !fs.existsSync(pidFile); attempt += 1) await new Promise((wait) => setTimeout(wait, 10));
		if (fs.existsSync(pidFile) && !fs.existsSync(closed)) process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGTERM");
		for (let attempt = 0; attempt < 400 && !fs.existsSync(closed); attempt += 1) await new Promise((wait) => setTimeout(wait, 10));
		assert.ok(fs.existsSync(closed), `Timed out closing recorded pane ${paneId}`);
		fs.writeFileSync(path.join(directory, "pane-closed"), "");
	}
	assert.ok(["rename", "run", "close"].includes(action), `Unexpected command: ${action}`);
	return reply({ result: { type: "ok" } });
}

void run();
