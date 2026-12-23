import assert from "node:assert/strict"
import test from "node:test"

import { INTIFACE_FUNCTION_TOOL_NAME, registerIntifaceDeviceTool } from "../tool-calling.js"

function createTool(overrides = {}) {
    let registeredTool
    const calls = {
        stopActions: 0,
        stopAll: 0,
        execute: [],
    }
    const state = {
        available: true,
        supported: true,
    }

    registerIntifaceDeviceTool({
        getContext: () => ({
            registerFunctionTool: (tool) => {
                registeredTool = tool
            },
        }),
        minimumDuration: 100,
        maximumDuration: 60000,
        isAvailable: () => state.available,
        supports: () => state.supported,
        stopActions: () => calls.stopActions++,
        stopAll: async () => calls.stopAll++,
        execute: async (operation, args) => calls.execute.push({ operation, args }),
        ...overrides,
    })

    assert.ok(registeredTool)
    return { tool: registeredTool, calls, state }
}

test("registers the Intiface tool with a structured schema", () => {
    const { tool } = createTool()

    assert.equal(tool.name, INTIFACE_FUNCTION_TOOL_NAME)
    assert.deepEqual(tool.parameters.required, ["operation"])
    assert.equal(tool.shouldRegister, undefined)
})

test("valid vibration starts only after validation", async () => {
    const { tool, calls } = createTool()

    const result = JSON.parse(await tool.action({ operation: "vibrate", intensity: 35 }))

    assert.equal(result.ok, true)
    assert.equal(calls.stopActions, 1)
    assert.deepEqual(calls.execute, [
        { operation: "vibrate", args: { operation: "vibrate", intensity: 35 } },
    ])
})

test("invalid arguments do not interrupt an active command", async () => {
    const { tool, calls } = createTool()

    await assert.rejects(
        tool.action({ operation: "oscillate", pattern: [25], interval: 0 }),
        /interval/,
    )

    assert.equal(calls.stopActions, 0)
    assert.deepEqual(calls.execute, [])
})

test("unsupported operations are rejected before stopping active output", async () => {
    const { tool, calls, state } = createTool()
    state.supported = false

    await assert.rejects(tool.action({ operation: "linear", start_position: 10, end_position: 90, duration: 1000 }), /does not support/)

    assert.equal(calls.stopActions, 0)
    assert.deepEqual(calls.execute, [])
})

test("disconnected execution returns a clear error without stopping active output", async () => {
    const { tool, calls, state } = createTool()
    state.available = false

    await assert.rejects(tool.action({ operation: "vibrate", intensity: 25 }), /not connected/)

    assert.equal(calls.stopActions, 0)
    assert.deepEqual(calls.execute, [])
})

test("stop uses the emergency stop path", async () => {
    const { tool, calls } = createTool()

    const result = JSON.parse(await tool.action({ operation: "stop" }))

    assert.equal(result.ok, true)
    assert.equal(calls.stopAll, 1)
    assert.equal(calls.stopActions, 0)
    assert.deepEqual(calls.execute, [])
})
