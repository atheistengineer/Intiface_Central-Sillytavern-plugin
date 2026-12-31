import assert from "node:assert/strict"
import test from "node:test"

import { createAnalysisTraceBuffer, createChatAnalyzer, DEFAULT_ANALYSIS_INSTRUCTIONS, DEFAULT_ANALYSIS_RESPONSE_TOKENS, parseAnalysisResponseLength, resolveAnalysisInstructions } from "../chat-analysis.js"
import { createIntifaceDeviceAction, createToolSchema, INTIFACE_FUNCTION_TOOL_NAME } from "../tool-calling.js"

function setup(executeOverride, instructions = "Custom instructions", getResponseLength = () => null) {
    const calls = []
    const errors = []
    const requests = []
    const traces = []
    const device = {}
    const state = {
        enabled: true,
        device,
        supported: ["vibrate", "linear_pattern"],
        connectedDevices: [{
            index: 1,
            name: "Test device",
            active: true,
            supportedOperations: ["vibrate", "linear_pattern"],
            features: [{ index: 0, name: "Main", outputs: [{ type: "Vibrate", valueRange: [0, 1] }] }],
        }],
    }
    const context = {
        chatId: "chat-1",
        chat: [
            { name: "User", is_user: true, mes: "Hello" },
            { name: "Character", is_user: false, mes: "Hello back" },
        ],
        generateRaw: (args) => new Promise((resolve, reject) => requests.push({ args, resolve, reject })),
    }
    const action = createIntifaceDeviceAction({
        minimumDuration: 100,
        maximumDuration: 60000,
        isConnected: () => Boolean(state.device),
        resolveDevice: (operation, index) => {
            if (!state.supported.includes(operation)) throw new Error("Unsupported operation.")
            return state.connectedDevices.find((item) => item.index === (index ?? 1))
        },
        cancelDeviceActions: () => calls.push("cancelDeviceActions"),
        stopAll: async () => calls.push("stopAll"),
        stopDevice: async () => {},
        execute: async (operation, args) => calls.push({ operation, args }),
    })
    const analyzer = createChatAnalyzer({
        getContext: () => context,
        isEnabled: () => state.enabled,
        getInstructions: () => instructions,
        getResponseLength,
        getDevice: () => state.device,
        getConnectedDevices: () => state.connectedDevices,
        getSupportedOperations: () => state.supported,
        minimumDuration: 100,
        maximumDuration: 60000,
        execute: executeOverride ?? action,
        reportError: (error) => errors.push(error.message),
        onTrace: (event) => traces.push(event),
    })
    return { analyzer, context, state, requests, calls, errors, traces }
}

test("sends editable instructions and recent user/character text and executes a validated pattern", async () => {
    const { analyzer, requests, calls, errors, traces } = setup()
    const pending = analyzer.analyze(1)
    assert.match(requests[0].args.systemPrompt, /Custom instructions/)
    assert.doesNotMatch(requests[0].args.systemPrompt, /5 seconds per sentence/)
    assert.match(requests[0].args.systemPrompt, /unpredictable durations between 500 and 5000 milliseconds per step/)
    assert.match(requests[0].args.systemPrompt, /interval array with one duration for each pattern step/)
    assert.match(requests[0].args.systemPrompt, /connectedDevices to understand the discovered devices/)
    assert.equal(requests[0].args.responseLength, null)
    assert.deepEqual(JSON.parse(requests[0].args.prompt), {
        intifaceTool: { name: INTIFACE_FUNCTION_TOOL_NAME, parameters: createToolSchema(100, 60000) },
        connectedDevices: [{
            index: 1,
            name: "Test device",
            active: true,
            supportedOperations: ["vibrate", "linear_pattern"],
            features: [{ index: 0, name: "Main", outputs: [{ type: "Vibrate", valueRange: [0, 1] }] }],
        }],
        supportedOperations: ["vibrate", "linear_pattern"],
        recentMessages: [
            { role: "user", name: "User", text: "Hello" },
            { role: "character", name: "Character", text: "Hello back" },
        ],
    })
    const command = { operation: "vibrate", pattern: [20, 40], interval: 1000, loop: 1 }
    requests[0].resolve(JSON.stringify(command))
    await pending
    assert.deepEqual(calls, ["cancelDeviceActions", { operation: "vibrate", args: command }])
    assert.deepEqual(errors, [])
    assert.deepEqual(traces.map((event) => event.stage), ["request", "response", "executing", "command-finished"])
    assert.equal(traces[0].options, requests[0].args)
    assert.equal(traces[1].response, JSON.stringify(command))
    assert.ok(traces.every((event) => event.elapsedMs >= 0))
})

test("refreshes supported capabilities and supplies the tool schema on every analysis request", async () => {
    const { analyzer, state, requests } = setup()
    for (const supported of [["vibrate"], ["rotate", "linear_pattern"], []]) {
        state.supported = supported
        const pending = analyzer.analyze(1)
        const prompt = JSON.parse(requests.at(-1).args.prompt)
        assert.deepEqual(prompt.supportedOperations, supported)
        assert.deepEqual(prompt.connectedDevices, [{ ...state.connectedDevices[0] }])
        assert.equal(Object.hasOwn(prompt, "possibleFeatures"), false)
        assert.deepEqual(prompt.intifaceTool.parameters, createToolSchema(100, 60000))
        assert.match(requests.at(-1).args.systemPrompt, /not a tool you can call here/)
        requests.at(-1).resolve('{"operation":"none"}')
        await pending
    }
})

test("analysis can select a non-active compatible device and rejects an incompatible selection", async () => {
    const { analyzer, state, requests, calls, errors } = setup()
    state.supported = ["vibrate", "linear_pattern", "constrict"]
    state.connectedDevices.push({ index: 2, name: "Other", active: false, supportedOperations: ["constrict"], features: [] })
    const command = { operation: "constrict", pattern: [20], interval: 1000, loop: 1, device_index: 2 }
    let pending = analyzer.analyze(1)
    requests.at(-1).resolve(JSON.stringify(command))
    await pending
    assert.deepEqual(calls, ["cancelDeviceActions", { operation: "constrict", args: command }])

    pending = analyzer.analyze(1)
    requests.at(-1).resolve(JSON.stringify({ ...command, device_index: 1 }))
    await pending
    assert.match(errors.at(-1), /invalid device or unsupported operation/)
    assert.equal(calls.length, 2)
})

test("analysis discards a response if the discovered device inventory changes", async () => {
    const { analyzer, state, requests, calls, traces } = setup()
    const pending = analyzer.analyze(1)
    state.connectedDevices.push({ index: 2, name: "Other", active: false, supportedOperations: ["constrict"], features: [] })
    requests[0].resolve('{"operation":"stop"}')
    await pending
    assert.deepEqual(calls, [])
    assert.match(traces.at(-1).reason, /Connected devices/)
})

test("sends the requested default instructions while retaining the output contract", async () => {
    const instructions = `Consider the recent conversation and choose a sex toy pattern that fits the events in the story. Do nothing for ordinary conversation. Be gentle during flirtatious statements. Fully engage when characters near orgasm. Stop when the user or a character asks to stop.

Always generate an output - even if it's "OK". If the device should be stopped, stop it.`
    const { analyzer, requests } = setup(undefined, DEFAULT_ANALYSIS_INSTRUCTIONS)
    const pending = analyzer.analyze(1)
    assert.ok(requests[0].args.systemPrompt.includes(instructions))
    assert.match(requests[0].args.systemPrompt, /"operation":"stop"/)
    requests[0].resolve('{"operation":"stop"}')
    await pending
})

test("updates previous defaults without overwriting custom instructions", () => {
    assert.equal(resolveAnalysisInstructions(null), DEFAULT_ANALYSIS_INSTRUCTIONS)
    assert.equal(resolveAnalysisInstructions("Actively respond to relevant conversation with varied, engaging device patterns. Match the pace and intensity to the scene and the user's preferences; use quicker rhythms when appropriate and adjust as the scene changes. During an active scene, prefer patterns lasting several seconds to avoid unnecessary gaps. Leave unrelated conversation alone, and immediately honor requests to slow down or stop."), DEFAULT_ANALYSIS_INSTRUCTIONS)
    assert.equal(resolveAnalysisInstructions("My custom prompt"), "My custom prompt")
    assert.equal(resolveAnalysisInstructions(""), "")
})

test("accepts OK responses as no action and executes explicit stop responses", async () => {
    const { analyzer, requests, calls, traces } = setup()
    for (const response of ["OK", '"OK"', "```json\n\"OK\"\n```", '{"operation":"stop"}']) {
        const pending = analyzer.analyze(1)
        requests.at(-1).resolve(response)
        await pending
    }
    assert.equal(traces.filter((event) => event.stage === "no-action").length, 3)
    assert.deepEqual(calls, ["stopAll"])
})

test("does nothing for disabled, system, or non-current messages", async () => {
    const { analyzer, context, state, requests } = setup()
    state.enabled = false
    await analyzer.analyze(1)
    state.enabled = true
    await analyzer.analyze(0)
    context.chat[1].is_system = true
    await analyzer.analyze(1)
    assert.equal(requests.length, 0)
})

test("without a connected device, analysis only requests one-step connection and discovery", async () => {
    const executed = []
    const { analyzer, state, requests, traces } = setup(async (command) => executed.push(command))
    state.device = null
    state.connectedDevices = []

    const pending = analyzer.analyze(1)
    const request = requests[0]
    const options = request.args
    const prompt = JSON.parse(options.prompt)
    request.resolve('{"operation":"connect_and_scan"}')
    await pending

    assert.deepEqual(prompt, {
        connectedDevices: [],
        availableOperation: "connect_and_scan",
    })
    assert.match(options.systemPrompt, /only allowed response is.*connect_and_scan/)
    assert.doesNotMatch(options.systemPrompt, /supported operations|vibrate|feature catalog/i)

    assert.deepEqual(executed, [{ operation: "connect_and_scan" }])
    assert.equal(traces.at(-1).stage, "command-finished")
})

test("keeps the latest six non-system messages and the end of long messages", async () => {
    const { analyzer, context, requests } = setup()
    context.chat = Array.from({ length: 10 }, (_, i) => ({ is_user: true, name: String(i), mes: "x".repeat(5000) + "latest" }))
    context.chat.splice(9, 0, { is_system: true, mes: "system" })
    const pending = analyzer.analyze(10)
    const messages = JSON.parse(requests[0].args.prompt).recentMessages
    assert.equal(messages.length, 6)
    assert.equal(messages[0].name, "4")
    assert.equal(messages[0].text.length, 2000)
    assert.ok(messages[0].text.endsWith("latest"))
    requests[0].resolve('{"operation":"none"}')
    await pending
})

test("only the latest request may execute, and stop or a chat/device change invalidates pending work", async () => {
    const { analyzer, context, state, requests, calls, traces } = setup()
    const first = analyzer.analyze(1)
    const second = analyzer.analyze(1)
    requests[1].resolve('{"operation":"stop"}')
    await second
    requests[0].resolve('{"operation":"stop"}')
    await first
    assert.deepEqual(calls, ["stopAll"])
    assert.equal(traces.find((event) => event.id === 1 && event.stage === "discarded").reason, "superseded by a newer message")

    const third = analyzer.analyze(1)
    analyzer.invalidate()
    requests[2].resolve('{"operation":"stop"}')
    await third
    const fourth = analyzer.analyze(1)
    context.chatId = "other"
    requests[3].resolve('{"operation":"stop"}')
    await fourth
    const fifth = analyzer.analyze(1)
    state.device = {}
    requests[4].resolve('{"operation":"stop"}')
    await fifth
    assert.deepEqual(calls, ["stopAll"])
})

test("rejects malformed, unsupported, unbounded and invalid commands without interrupting output", async () => {
    const { analyzer, requests, calls, errors } = setup()
    for (const response of [
        "not json",
        '{"operation":"connect"}',
        '{"operation":"rotate","pattern":[20],"interval":1000,"loop":1}',
        '{"operation":"vibrate","pattern":[20],"interval":1000}',
        '{"operation":"vibrate","pattern":[200],"interval":1000,"loop":1}',
        '{"operation":"vibrate","pattern":[20],"interval":[],"loop":1}',
        '{"operation":"vibrate","pattern":[20],"interval":[500,0],"loop":1}',
        '{"operation":"vibrate","pattern":[20,30,40],"interval":[10000,100],"loop":3}',
        '{"operation":"linear_pattern","segments":[{"start":0,"end":100,"durations":[60000],"loop":2}],"repeat":false}',
    ]) {
        const pending = analyzer.analyze(1)
        requests.at(-1).resolve(response)
        await pending
    }
    assert.equal(errors.length, 9)
    assert.deepEqual(calls, [])
})

test("executes varying intervals and accepts the one-minute duration boundary", async () => {
    const { analyzer, requests, calls, errors } = setup()
    const commands = [
        { operation: "vibrate", pattern: [20, 40, 60], interval: [500, 1250, 5000], loop: 2 },
        { operation: "vibrate", pattern: [20, 40, 60], interval: [10000], loop: 2 },
    ]
    for (const command of commands) {
        const pending = analyzer.analyze(1)
        requests.at(-1).resolve(JSON.stringify(command))
        await pending
    }
    assert.deepEqual(calls, [
        "cancelDeviceActions", { operation: "vibrate", args: commands[0] },
        "cancelDeviceActions", { operation: "vibrate", args: commands[1] },
    ])
    assert.deepEqual(errors, [])
})

test("accepts finite linear patterns and reports generation errors", async () => {
    const { analyzer, requests, calls, errors, traces } = setup()
    const pending = analyzer.analyze(1)
    const command = { operation: "linear_pattern", segments: [{ start: 0, end: 80, durations: [1000], loop: 2 }], repeat: false }
    requests[0].resolve(`\`\`\`json\n${JSON.stringify(command)}\n\`\`\``)
    await pending
    assert.deepEqual(calls, ["cancelDeviceActions", { operation: "linear_pattern", args: command }])

    const failed = analyzer.analyze(1)
    requests[1].reject(new Error("API unavailable"))
    await failed
    assert.deepEqual(errors, ["API unavailable"])
    assert.equal(traces.at(-1).stage, "error")
    assert.equal(traces.at(-1).error, "API unavailable")
})

test("uses unmodified provider text instead of chat response cleanup", async () => {
    const { analyzer, context, calls, traces } = setup()
    context.generateRawData = async () => ({
        choices: [{ finish_reason: "stop", message: { content: '<think>private reasoning</think>{"operation":"vibrate","pattern":[30],"interval":500,"loop":1}' } }],
        usage: { completion_tokens: 20 },
    })
    context.extractMessageFromData = (data) => data.choices[0].message.content
    context.generateRaw = () => { throw new Error("Chat cleanup removed the response") }
    await analyzer.analyze(1)
    assert.equal(calls[1].operation, "vibrate")
    assert.deepEqual(traces.find((event) => event.stage === "provider-result").usage, { completion_tokens: 20 })
    assert.doesNotMatch(JSON.stringify(traces), /private reasoning/)
})

test("reports empty or filtered provider output with finish metadata and does not execute", async () => {
    const { analyzer, context, calls, errors, traces } = setup()
    context.generateRawData = async () => ({
        choices: [{ finish_reason: "length", message: { content: "", reasoning_content: "private reasoning" } }],
        usage: { completion_tokens: 200, completion_tokens_details: { reasoning_tokens: 200 } },
    })
    context.extractMessageFromData = (data) => data.choices[0].message.content
    await analyzer.analyze(1)
    assert.match(errors[0], /no response text.*Finish reason: length/)
    const result = traces.find((event) => event.stage === "provider-result")
    assert.equal(result.hasReasoning, true)
    assert.equal(result.usage.reasoning_tokens, 200)
    assert.doesNotMatch(JSON.stringify(traces), /private reasoning/)

    context.generateRawData = async () => ({
        choices: [{ finish_reason: "content_filter", message: { content: '{"operation":"stop"}' } }],
    })
    await analyzer.analyze(1)
    assert.match(errors[1], /refused or filtered/)
    assert.deepEqual(calls, [])
})

test("reports incomplete reasoning without exposing it in diagnostics", async () => {
    const { analyzer, context, calls, errors, traces } = setup()
    context.generateRawData = async () => ({ choices: [{ finish_reason: "length" }] })
    context.extractMessageFromData = () => "<think>private reasoning"
    await analyzer.analyze(1)
    assert.match(errors[0], /incomplete reasoning/)
    assert.doesNotMatch(JSON.stringify(traces), /private reasoning/)
    assert.deepEqual(calls, [])
})

test("explains legacy empty-generation errors and validates the optional response token limit", async () => {
    const { analyzer, requests, errors } = setup(undefined, "Custom instructions", () => parseAnalysisResponseLength("1024"))
    const pending = analyzer.analyze(1)
    assert.equal(requests[0].args.responseLength, 1024)
    requests[0].reject(new Error("No message generated"))
    await pending
    assert.match(errors[0], /response cleanup.*token limit/)
    assert.equal(DEFAULT_ANALYSIS_RESPONSE_TOKENS, 50000)
    assert.equal(parseAnalysisResponseLength(String(DEFAULT_ANALYSIS_RESPONSE_TOKENS)), 50000)
    assert.equal(parseAnalysisResponseLength("0"), null)
    assert.equal(parseAnalysisResponseLength("1024"), 1024)
    for (const value of ["", "-1", "1.5", "1e3", "9007199254740992"]) {
        assert.throws(() => parseAnalysisResponseLength(value), /non-negative integer/)
    }
})

test("diagnostics are opt-in, bounded, and do not restore cleared in-flight requests", () => {
    let displayed
    const buffer = createAnalysisTraceBuffer((entries) => { displayed = JSON.parse(JSON.stringify(entries)) }, 2)
    buffer.record({ id: 1, stage: "request", options: "private" })
    buffer.setEnabled(true)
    assert.deepEqual(displayed, [])
    buffer.record({ id: 1, stage: "request", options: "private" })
    buffer.record({ id: 1, stage: "response", response: "answer" })
    assert.equal(displayed[0].events.length, 2)
    buffer.record({ id: 2, stage: "skipped", reason: "No device" })
    buffer.record({ id: 3, stage: "request" })
    assert.deepEqual(displayed.map((entry) => entry.id), [2, 3])
    buffer.clear()
    buffer.record({ id: 3, stage: "response", response: "late" })
    assert.deepEqual(displayed, [])
    buffer.setEnabled(false)
    buffer.record({ id: 4, stage: "request" })
    assert.deepEqual(displayed, [])
})

test("diagnostics explain skipped messages and no-action responses", async () => {
    const { analyzer, state, requests, traces } = setup()
    state.device = null
    const discovery = analyzer.analyze(1)
    requests[0].resolve('{"operation":"connect_and_scan"}')
    await discovery
    assert.equal(traces.at(-1).operation, "connect_and_scan")

    state.device = {}
    const pending = analyzer.analyze(1)
    requests[1].resolve('{"operation":"none"}')
    await pending
    assert.equal(traces.at(-1).stage, "no-action")
})

test("diagnostics report execution cancelled after device output is stopped", async () => {
    const { analyzer, requests, traces } = setup(async () => false)
    const pending = analyzer.analyze(1)
    requests[0].resolve('{"operation":"vibrate","pattern":[30],"interval":400,"loop":1}')
    await pending
    assert.equal(traces.at(-1).stage, "discarded")
    assert.equal(traces.at(-1).reason, "Execution was cancelled.")
})
