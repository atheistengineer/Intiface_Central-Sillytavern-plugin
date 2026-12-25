import assert from "node:assert/strict"
import test from "node:test"

import { createChatAnalyzer } from "../chat-analysis.js"
import { createIntifaceDeviceAction } from "../tool-calling.js"

function setup() {
    const calls = []
    const errors = []
    const requests = []
    const device = {}
    const state = { enabled: true, device, supported: ["vibrate", "linear_pattern"] }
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
        isAvailable: () => Boolean(state.device),
        supports: (operation) => state.supported.includes(operation),
        stopActions: () => calls.push("stopActions"),
        stopAll: async () => calls.push("stopAll"),
        execute: async (operation, args) => calls.push({ operation, args }),
    })
    const analyzer = createChatAnalyzer({
        getContext: () => context,
        isEnabled: () => state.enabled,
        getInstructions: () => "Custom instructions",
        getDevice: () => state.device,
        getSupportedOperations: () => state.supported,
        execute: action,
        reportError: (error) => errors.push(error.message),
    })
    return { analyzer, context, state, requests, calls, errors }
}

test("sends editable instructions and recent user/character text and executes a validated pattern", async () => {
    const { analyzer, requests, calls, errors } = setup()
    const pending = analyzer.analyze(1)
    assert.match(requests[0].args.systemPrompt, /Custom instructions/)
    assert.deepEqual(JSON.parse(requests[0].args.prompt), {
        supportedOperations: ["vibrate", "linear_pattern"],
        recentMessages: [
            { role: "user", name: "User", text: "Hello" },
            { role: "character", name: "Character", text: "Hello back" },
        ],
    })
    const command = { operation: "vibrate", pattern: [20, 40], interval: 1000, loop: 1 }
    requests[0].resolve(JSON.stringify(command))
    await pending
    assert.deepEqual(calls, ["stopActions", { operation: "vibrate", args: command }])
    assert.deepEqual(errors, [])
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

test("keeps only the last eight non-system messages with bounded text", async () => {
    const { analyzer, context, requests } = setup()
    context.chat = Array.from({ length: 10 }, (_, i) => ({ is_user: true, name: String(i), mes: "x".repeat(5000) }))
    context.chat.splice(9, 0, { is_system: true, mes: "system" })
    const pending = analyzer.analyze(10)
    const messages = JSON.parse(requests[0].args.prompt).recentMessages
    assert.equal(messages.length, 8)
    assert.equal(messages[0].name, "2")
    assert.equal(messages[0].text.length, 4000)
    requests[0].resolve('{"operation":"none"}')
    await pending
})

test("only the latest request may execute, and stop or a chat/device change invalidates pending work", async () => {
    const { analyzer, context, state, requests, calls } = setup()
    const first = analyzer.analyze(1)
    const second = analyzer.analyze(1)
    requests[1].resolve('{"operation":"stop"}')
    await second
    requests[0].resolve('{"operation":"stop"}')
    await first
    assert.deepEqual(calls, ["stopAll"])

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
        '{"operation":"linear_pattern","segments":[{"start":0,"end":100,"durations":[60000],"loop":2}],"repeat":false}',
    ]) {
        const pending = analyzer.analyze(1)
        requests.at(-1).resolve(response)
        await pending
    }
    assert.equal(errors.length, 6)
    assert.deepEqual(calls, [])
})

test("accepts finite linear patterns and reports generation errors", async () => {
    const { analyzer, requests, calls, errors } = setup()
    const pending = analyzer.analyze(1)
    const command = { operation: "linear_pattern", segments: [{ start: 0, end: 80, durations: [1000], loop: 2 }], repeat: false }
    requests[0].resolve(`\`\`\`json\n${JSON.stringify(command)}\n\`\`\``)
    await pending
    assert.deepEqual(calls, ["stopActions", { operation: "linear_pattern", args: command }])

    const failed = analyzer.analyze(1)
    requests[1].reject(new Error("API unavailable"))
    await failed
    assert.deepEqual(errors, ["API unavailable"])
})
