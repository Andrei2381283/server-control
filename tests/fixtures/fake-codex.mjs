import { createInterface } from "node:readline";

const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const emit = (method, params) => send({ method, params });
let loggedIn = process.env.TEST_CODEX_LOGIN !== "required";
let loginCount = 0;
let threadId;
let turnId;
let turnCount = 0;
let recovering = false;
let approvalId;
let threadMethod;
let threadModel;

function complete(status, error) {
  emit("turn/completed", { threadId, turn: { id: turnId, status, error } });
}

for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  const { id, method, params = {}, result } = message;
  const reply = (value) => send({ id, result: value });
  if (method === "initialize") reply({});
  else if (method === "account/read") {
    if (recovering && params.refreshToken) {
      recovering = false;
      reply({ account: null });
    } else reply({ account: loggedIn ? { type: "chatgpt" } : null });
  } else if (method === "account/login/start") {
    const number = ++loginCount;
    const loginId = "login-" + number;
    reply({ type: "chatgptDeviceCode", loginId, userCode: "TEST-" + number, verificationUrl: "https://auth.openai.com/codex/device" });
    setTimeout(() => {
      const success = process.env.TEST_CODEX_EXPIRE !== "once" || number > 1;
      loggedIn = success;
      emit("account/login/completed", { loginId, success });
    }, 350);
  } else if (method === "model/list") {
    const model = (id, efforts) => ({
      id: "picker-" + id, model: id, displayName: "Model " + id,
      supportedReasoningEfforts: efforts.map(reasoningEffort => ({ reasoningEffort })),
    });
    if (params.includeHidden !== false) throw new Error("Expected a visible model list");
    if (params.cursor === "next") reply({ data: [model("second", ["medium", "xhigh"])], nextCursor: null });
    else reply({ data: [model("first", ["low", "medium", "high", "xhigh", "max"])], nextCursor: "next" });
  } else if (method === "account/login/cancel" || method === "thread/unsubscribe") reply({});
  else if (method === "thread/start" || method === "thread/resume") {
    if (params.model === "inaccessible-model") {
      send({ id, error: { code: -32602, message: "Model inaccessible-model is not available" } });
      continue;
    }
    const savedThreadId = params.threadId ?? "test-thread";
    threadMethod = method;
    threadModel = params.model;
    reply({ thread: { id: savedThreadId } });
  } else if (method === "turn/start") {
    threadId = params.threadId;
    turnId = "test-turn-" + ++turnCount;
    emit("turn/started", { threadId, turn: { id: turnId } });
    reply({ turn: { id: turnId } });
    const text = params.input[0].text;
    if (text.startsWith("Crash")) process.exit(9);
    if (text.startsWith("Malformed")) {
      process.stdout.write("this is not JSON\n");
      continue;
    }
    if (text.startsWith("Expired")) {
      recovering = true;
      loggedIn = false;
      complete("failed", { message: "Unauthorized", codexErrorInfo: "unauthorized" });
      continue;
    }
    if (text.startsWith("Approve")) {
      approvalId = "approve-" + turnId;
      send({
        id: approvalId, method: "item/commandExecution/requestApproval",
        params: { threadId, turnId, itemId: "shell", command: "pwd", cwd: process.cwd() },
      });
      continue;
    }
    const change = {
      id: "patch", type: "fileChange", status: "completed",
      changes: [{ path: "example.txt", kind: { type: "add" }, diff: "new line\n" }],
    };
    emit("item/completed", { threadId, turnId, item: { ...change, id: "denied", status: "declined" } });
    emit("item/completed", { threadId, turnId: "old-turn", item: { ...change, id: "old" } });
    emit("item/completed", { threadId, turnId, item: change });
    emit("item/completed", { threadId, turnId, item: change });
    const answer = text.startsWith("Settings")
      ? JSON.stringify({ threadId, threadMethod, threadModel, model: params.model, effort: params.effort })
      : "Done";
    emit("item/completed", { threadId, turnId, item: { id: "answer", type: "agentMessage", phase: "final_answer", text: answer } });
    complete("completed");
  } else if (method === "turn/interrupt") {
    reply({});
    complete("interrupted");
  } else if (approvalId && id === approvalId) {
    approvalId = undefined;
    emit("item/completed", {
      threadId, turnId, item: { id: "decision", type: "agentMessage", phase: "final_answer", text: result.decision },
    });
    complete("completed");
  }
}
