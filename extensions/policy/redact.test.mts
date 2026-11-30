import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { redactCommand } from "./redact.ts";

const REDACTED = "[redacted]";

describe("redactCommand", () => {
	it("keeps ordinary commands and similarly named values unchanged", () => {
		const commands = [
			"rg -n 'pattern' src/ | head -20",
			"COUNT=5 node run.mjs",
			"COMPASS=north tool",
			"PASSPORT=123 tool",
			"SECRETARY=jane tool",
			"AUTHORS=alice tool",
			"TOKENIZER=x tool",
			"tool --keyboard-layout us",
			"git log 2a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b",
		];
		for (const command of commands) assert.equal(redactCommand(command), command);
	});

	it("keeps colon labels inside recorded prose unchanged", () => {
		const commands = [
			"printf 'On authorization: send the task to the worker'",
			"printf 'The secret: use small batches for review'",
			'printf "Use password: follow the documented setup"',
			"printf 'authorization: send the task to the worker'",
			"echo The token: use the next step",
			"curl -H 'On authorization: send the task to the worker' https://host",
			"tool --header-note 'The secret: use small batches for review'",
		];
		for (const command of commands) assert.equal(redactCommand(command), command);
	});

	it("does not extend a colon field across physical lines", () => {
		const commands = [
			"password:\nKeep the source intact.",
			"password\n: Keep the source intact.",
			"curl -H 'Authorization:\nKeep the source intact.' https://host",
		];
		for (const command of commands) assert.equal(redactCommand(command), command);
	});

	it("still removes recognizable tokens inside prose", () => {
		const token = `ghp_${"ABCDEFGHIJKLMNOPQRST"}`;
		assert.equal(
			redactCommand(`printf 'On authorization: send ${token} to the worker'`),
			`printf 'On authorization: send ${REDACTED} to the worker'`,
		);
	});

	it("redacts sensitive assignments without swallowing later query fields or quotes", () => {
		assert.equal(
			redactCommand("API_TOKEN=fake-value curl https://host/x"),
			`API_TOKEN=${REDACTED} curl https://host/x`,
		);
		assert.equal(redactCommand("curl 'https://x?a=1&token=fake-value'"), `curl 'https://x?a=1&token=${REDACTED}'`);
		assert.equal(
			redactCommand("curl -d 'a=1&api_key=fake-value' https://x"),
			`curl -d 'a=1&api_key=${REDACTED}' https://x`,
		);
	});

	it("redacts sensitive JSON and colon-delimited fields", () => {
		assert.equal(
			redactCommand(`curl -d '{"api_key":"fake-value","secret":"fake-secret"}' https://x`),
			`curl -d '{"api_key":${REDACTED},"secret":${REDACTED}}' https://x`,
		);
		assert.equal(
			redactCommand("password: fake-value\napi_key: fake-value"),
			`password: ${REDACTED}\napi_key: ${REDACTED}`,
		);
	});

	it("redacts sensitive long and tool-specific short flags", () => {
		const cases = new Map([
			["tool --api-key fake-value --verbose", `tool --api-key ${REDACTED} --verbose`],
			["curl -u alice:fake-pass https://host", `curl -u ${REDACTED} https://host`],
			["sshpass -p fake-pass ssh host", `sshpass -p ${REDACTED} ssh host`],
			["mysql -pFakePass db", `mysql -p${REDACTED} db`],
			["redis-cli -a fake-pass PING", `redis-cli -a ${REDACTED} PING`],
			["docker login -u alice -p fake-pass registry", `docker login -u alice -p ${REDACTED} registry`],
		]);
		for (const [command, expected] of cases) assert.equal(redactCommand(command), expected);
	});

	it("redacts flags past quoted and escaped separators", () => {
		const samples = [
			"curl -A 'Sample; preview' -u sample-placeholder",
			'curl -A "Sample | preview" --user="sample placeholder"',
			String.raw`curl -A Sample\&preview -u sample-placeholder`,
			"curl \\\n-u sample-placeholder; printf -u plain",
			String.raw`sample="curl -u \"sample placeholder\""`,
			String.raw`sample="curl -A \"Sample & preview\" -u sample-placeholder"`,
			"TOKEN=$(curl -u sample-placeholder)",
		];
		for (const text of samples) {
			const redacted = redactCommand(text);
			assert.doesNotMatch(redacted, /placeholder/);
			assert.match(redacted, /-u(?:ser=|\s+)\[redacted\]|--user=\[redacted\]/);
		}
		assert.equal(redactCommand("curl -u sample-placeholder; printf -u plain"), `curl -u ${REDACTED}; printf -u plain`);
	});

	it("retains tool flag recognition inside existing command text forms", () => {
		const samples = [
			"sample=`curl -u sample-placeholder preview`",
			"(curl -u sample-placeholder preview)",
			"diff <(curl -u sample-placeholder preview) plain",
			'sample="curl -u sample-placeholder preview"',
			'export SAMPLE="mysql -psample-placeholder preview"',
			`sh -c 'printf "curl -u sample-placeholder preview"'`,
		];
		for (const text of samples) assert.doesNotMatch(redactCommand(text), /placeholder/);
	});

	it("redacts attached curl and sshpass values without treating long options as short ones", () => {
		assert.equal(redactCommand("sshpass -psample-placeholder preview"), `sshpass -p${REDACTED} preview`);
		assert.equal(
			redactCommand(`curl -u'sample placeholder' --user-agent preview --upload-file plain`),
			`curl -u${REDACTED} --user-agent preview --upload-file plain`,
		);
	});

	it("redacts authorization, API-key, and cookie headers", () => {
		assert.equal(
			redactCommand('curl -H "Authorization: Bearer abcdefghijklmnop" https://host'),
			`curl -H "Authorization: ${REDACTED}" https://host`,
		);
		assert.equal(
			redactCommand("curl -H 'X-Api-Key: fake-value' https://host"),
			`curl -H 'X-Api-Key: ${REDACTED}' https://host`,
		);
		assert.equal(
			redactCommand("curl -H 'Cookie: foo=fake-value' https://host"),
			`curl -H 'Cookie: ${REDACTED}' https://host`,
		);
	});

	it("redacts colon fields at structural boundaries", () => {
		const cases = new Map([
			["  password: fake-value\n\tapi_key: fake-value", `  password: ${REDACTED}\n\tapi_key: ${REDACTED}`],
			["curl -H'Cookie: foo=fake-value' https://host", `curl -H'Cookie: ${REDACTED}' https://host`],
			["curl --header 'X-Api-Key: fake-value' https://host", `curl --header 'X-Api-Key: ${REDACTED}' https://host`],
			[
				'curl --header="Authorization: fake-value" https://host',
				`curl --header="Authorization: ${REDACTED}" https://host`,
			],
			["curl -H X-Api-Key:fake-value https://host", `curl -H X-Api-Key:${REDACTED} https://host`],
		]);
		for (const [command, expected] of cases) assert.equal(redactCommand(command), expected);
	});

	it("redacts URL credentials and keeps a present user", () => {
		assert.equal(
			redactCommand("git clone https://alice:fake-pass@host/repo.git"),
			`git clone https://alice:${REDACTED}@host/repo.git`,
		);
		assert.equal(redactCommand("curl http://:fake-pass@host/x"), `curl http://:${REDACTED}@host/x`);
	});

	it("redacts private keys, vendor keys, access ids, JWTs, and opaque base64", () => {
		// Key-shaped fixtures are built at runtime so the committed text carries
		// no literal that external secret scanners match; the redactor still
		// receives the full shape.
		const stripeShape = `sk_live_${"51HZxabcdefghijklmnopqrstuvwxyz"}`;
		const slackShape = `xoxc-${"123456789012"}-${"123456789012"}`;
		const githubShape = `ghp_${"ABCDEFGHIJKLMNOPQRST"}`;
		const awsAccessShape = `AKIA${"IOSFODNN7EXAMPLE"}`;
		const joseShape = `eyJ${"abcdefghijk"}.${"abcdefghijkl"}.${"abcdefghijk"}`;
		const awsSecretShape = `wJalrXUtnFEMI/${"K7MDENG/bPxRfiCY"}${"EXAMPLEKEY"}`;
		const commands = [
			`echo '-----BEGIN ${"PRIVATE KEY"}-----\nfake-body\n-----END ${"PRIVATE KEY"}-----'`,
			`echo ${stripeShape}`,
			`echo ${slackShape}`,
			`export X=${githubShape}`,
			`AWS_ACCESS_KEY_ID=${awsAccessShape}`,
			`echo ${joseShape}`,
			`echo ${awsSecretShape}`,
			`echo AIza${"A".repeat(35)}`,
		];
		for (const command of commands) assert.match(redactCommand(command), /\[redacted\]/);
		const opaqueShape = `YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXo6${"MTIzNDU2Nzg5MDo="}`;
		assert.equal(redactCommand(`echo ${opaqueShape}`), `echo ${REDACTED}`);
	});

	it("bounds work and stored text for a long command", () => {
		const result = redactCommand(`echo ${"x".repeat(5000)}`);
		assert.equal(result.length, 4097);
		assert.ok(result.endsWith("…"));
	});
});
