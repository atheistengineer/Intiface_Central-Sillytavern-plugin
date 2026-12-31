import assert from "node:assert/strict"
import test from "node:test"

import { INTIFACE_FUNCTION_TOOL_NAME, registerIntifaceDeviceTool } from "../tool-calling.js"

function createTool(overrides = {}) {
    let registeredTool
    const calls = {
        stopActions: 0,
        cancelled: [],
        stopAll: 0,
        execute: [],
    }
    const devices = [{ index: 3, name: "Test device", features: [{ name: "Main", outputs: [{ type: "Vibrate" }] }] }]
    const features = [{ type: "Vibrate", supportedByConnectedDevices: true }, { type: "Rotate", supportedByConnectedDevices: false }]
    const state = {
        available: true,
        connected: true,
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
        isConnected: () => state.connected,
        resolveDevice: () => {
            if (!state.available) throw new Error("Intiface Central is not connected to a device.")
            if (!state.supported) throw new Error("The connected device does not support this operation.")
            return devices[0]
        },
        stopActions: () => calls.stopActions++,
        cancelDeviceActions: (target) => calls.cancelled.push(target.index),
        stopAll: async () => calls.stopAll++,
        stopDevice: async () => {},
        execute: async (operation, args) => calls.execute.push({ operation, args }),
        getConnectedDevices: () => devices,
        getFeatureCatalog: () => features,
        ...overrides,
    })

    assert.ok(registeredTool)
    return { tool: registeredTool, calls, state }
}

test("registers the Intiface tool with a structured schema", () => {
    const { tool } = createTool()

    assert.equal(tool.name, INTIFACE_FUNCTION_TOOL_NAME)
    assert.deepEqual(tool.parameters.required, ["operation"])
    assert.ok(tool.parameters.properties.operation.enum.includes("connect_and_scan"))
    assert.ok(tool.parameters.properties.operation.enum.includes("list_devices"))
    assert.ok(tool.parameters.properties.operation.enum.includes("list_features"))
    assert.equal(tool.parameters.properties.device_index.type, "integer")
    assert.equal(tool.shouldRegister, undefined)
})

test("describes consensual roleplay use, available controls, and concurrency limits", () => {
    const { tool } = createTool()

    assert.match(tool.description, /explicitly consented/)
    assert.match(tool.description, /ordinary conversation/)
    assert.match(tool.description, /simultaneous multi-motor vibration/)
    assert.match(tool.description, /linear_speed/)
    assert.match(tool.description, /patterns on different devices can run concurrently/)
    assert.match(tool.description, /use connect_and_scan/)
    assert.match(tool.description, /complete catalog of possible toy output features/)
})

test("valid vibration starts only after validation", async () => {
    const { tool, calls } = createTool()

    const result = JSON.parse(await tool.action({ operation: "vibrate", intensity: 35 }))

    assert.equal(result.ok, true)
    assert.equal(result.device_index, 3)
    assert.deepEqual(calls.cancelled, [3])
    assert.deepEqual(calls.execute, [
        { operation: "vibrate", args: { operation: "vibrate", intensity: 35 } },
    ])
})

test("connect is always executable without an existing connection", async () => {
    const { tool, calls, state } = createTool()
    state.available = false
    state.connected = false

    const result = JSON.parse(await tool.action({ operation: "connect", server_address: "127.0.0.1:12345" }))

    assert.equal(result.ok, true)
    assert.equal(calls.stopActions, 0)
    assert.deepEqual(calls.execute, [
        {
            operation: "connect",
            args: { operation: "connect", server_address: "127.0.0.1:12345" },
        },
    ])
})

test("scan requires a server connection but not a discovered device", async () => {
    const { tool, calls, state } = createTool()
    state.available = false

    const result = JSON.parse(await tool.action({ operation: "scan" }))

    assert.equal(result.ok, true)
    assert.equal(result.devices[0].name, "Test device")
    assert.equal(calls.stopActions, 0)
    assert.deepEqual(calls.execute, [{ operation: "scan", args: { operation: "scan" } }])
})

test("list_devices returns the current inventory, optionally filtered by index, without scanning", async () => {
    const devices = [
        { index: 1, name: "First", features: [{ outputs: [{ type: "Vibrate" }] }] },
        { index: 2, name: "Second", features: [{ outputs: [{ type: "Oscillate" }] }] },
    ]
    const { tool, calls, state } = createTool({ getConnectedDevices: () => devices })
    assert.deepEqual(JSON.parse(await tool.action({ operation: "list_devices" })).devices, devices)
    assert.deepEqual(JSON.parse(await tool.action({ operation: "list_devices", device_index: 2 })).devices, [devices[1]])
    await assert.rejects(tool.action({ operation: "list_devices", device_index: 9 }), /Device index 9 is not connected/)
    assert.deepEqual(calls.execute, [])
    state.connected = false
    await assert.rejects(tool.action({ operation: "list_devices" }), /not connected/)
})

test("connect_and_scan connects and returns discovered device features in one call", async () => {
    const { tool, calls, state } = createTool()
    state.available = false
    state.connected = false

    const result = JSON.parse(await tool.action({ operation: "connect_and_scan", server_address: "127.0.0.1:12345" }))

    assert.equal(result.ok, true)
    assert.equal(result.operation, "connect_and_scan")
    assert.equal(result.devices[0].features[0].outputs[0].type, "Vibrate")
    assert.deepEqual(calls.execute, [{
        operation: "connect_and_scan",
        args: { operation: "connect_and_scan", server_address: "127.0.0.1:12345" },
    }])
})

test("full possible-feature catalog is returned only when explicitly requested", async () => {
    const { tool, calls } = createTool()

    const result = JSON.parse(await tool.action({ operation: "list_features" }))

    assert.deepEqual(result.features, [
        { type: "Vibrate", supportedByConnectedDevices: true },
        { type: "Rotate", supportedByConnectedDevices: false },
    ])
    assert.deepEqual(calls.execute, [])
})

test("feature catalog cannot be requested before a toy is discovered", async () => {
    const { tool, state } = createTool({ getConnectedDevices: () => [] })
    state.available = false
    state.connected = false

    await assert.rejects(tool.action({ operation: "list_features" }), /call connect_and_scan first/)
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

test("validates and forwards an optional device index; indexed stop addresses that device", async () => {
    const selected = { index: 7, name: "Other device" }
    const resolutions = []
    const { tool, calls } = createTool({
        resolveDevice: (operation, index) => {
            resolutions.push({ operation, index })
            if (index !== 7) throw new Error("Device not connected")
            return selected
        },
        execute: async (operation, args, target) => calls.execute.push({ operation, args, target }),
        stopDevice: async (target) => calls.execute.push({ operation: "stop", target }),
    })

    const args = { operation: "vibrate", intensity: 30, device_index: 7 }
    const result = JSON.parse(await tool.action(args))
    assert.deepEqual(resolutions, [{ operation: "vibrate", index: 7 }])
    assert.deepEqual(calls.execute, [{ operation: "vibrate", args, target: selected }])
    assert.equal(result.device_index, 7)
    assert.equal(result.device_name, "Other device")
    for (const index of [-1, 1.5, "7"]) {
        await assert.rejects(tool.action({ ...args, device_index: index }), /device_index/)
    }
    const stopped = JSON.parse(await tool.action({ operation: "stop", device_index: 7 }))
    assert.equal(stopped.device_index, 7)
    assert.equal(stopped.device_name, "Other device")
    assert.equal(calls.stopAll, 0)
    assert.deepEqual(calls.execute.at(-1), { operation: "stop", target: selected })
    assert.deepEqual(calls.cancelled, [7, 7])
})

test("server-wide operations reject a device index rather than implying device selection", async () => {
    const { tool } = createTool()
    for (const operation of ["connect", "scan", "list_features"]) {
        await assert.rejects(tool.action({ operation, device_index: 1 }), /server-wide/)
    }
})

test("switching devices cancels only the selected device and does not stop the previous device", async () => {
    const first = { index: 1, name: "First" }
    const second = { index: 2, name: "Second" }
    const stopped = []
    const executed = []
    const { tool } = createTool({
        resolveDevice: (_operation, index) => {
            if (index === 1) return first
            if (index === 2) return second
            throw new Error("Device not connected")
        },
        stopDevice: async (target) => {
            stopped.push(target.index)
        },
        execute: async (_operation, _args, target) => executed.push(target.index),
    })

    await tool.action({ operation: "vibrate", intensity: 30, device_index: 1 })
    await tool.action({ operation: "vibrate", intensity: 30, device_index: 2 })
    assert.deepEqual(stopped, [])
    assert.deepEqual(executed, [1, 2])
})

test("a stale analysis does not cancel or start a device", async () => {
    const devices = [{ index: 1, name: "First" }, { index: 2, name: "Second" }]
    const executed = []
    const { tool, calls } = createTool({
        resolveDevice: (_operation, index) => devices.find((item) => item.index === index),
        execute: async (_operation, _args, target) => executed.push(target.index),
    })

    await tool.action({ operation: "vibrate", intensity: 30, device_index: 1 })
    assert.equal(await tool.action({ operation: "vibrate", intensity: 30, device_index: 2 }, () => false), false)
    assert.deepEqual(calls.cancelled, [1])
    assert.deepEqual(executed, [1])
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
    state.connected = false

    await assert.rejects(tool.action({ operation: "vibrate", intensity: 25 }), /not connected/)

    assert.equal(calls.stopActions, 0)
    assert.deepEqual(calls.execute, [])
})

test("scan reports a clear error while disconnected", async () => {
    const { tool, calls, state } = createTool()
    state.connected = false

    await assert.rejects(tool.action({ operation: "scan" }), /not connected/)

    assert.equal(calls.stopActions, 0)
    assert.deepEqual(calls.execute, [])
})

test("stop uses the emergency stop path", async () => {
    const { tool, calls, state } = createTool()
    state.available = false

    const result = JSON.parse(await tool.action({ operation: "stop" }))

    assert.equal(result.ok, true)
    assert.equal(calls.stopAll, 1)
    assert.equal(calls.stopActions, 0)
    assert.deepEqual(calls.execute, [])
})
