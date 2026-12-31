import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import vm from "node:vm"
import * as buttplug from "buttplug"
import { createIntifaceDeviceAction, registerIntifaceDeviceTool, validateIntifaceArguments } from "../tool-calling.js"

function createHarness(supported = true) {
    const elements = new Map()
    const timers = new Map()
    const outputs = []
    const storage = new Map()
    let timerId = 0
    let tool

    function element(key) {
        if (!elements.has(key)) {
            const entry = {
                value: undefined,
                children: [],
                handlers: {},
                val(value) { if (value === undefined) return this.value; this.value = value; return this },
                text(value) { this.textValue = value; return this },
                html(value) { this.htmlValue = value; return this },
                append(child) { this.children.push(child); return this },
                empty() { this.children = []; return this },
                on(event, handler) { this.handlers[event] = handler; return this },
                trigger() { return this },
                is() { return false },
                hide() { return this },
                show() { return this },
                removeClass() { return this },
                addClass() { return this },
            }
            elements.set(key, entry)
        }
        return elements.get(key)
    }

    function $(selector) {
        if (typeof selector === "function") return
        if (selector.startsWith("<")) {
            const id = selector.match(/id="([^"]+)"/)?.[1]
            return element(id ? `#${id}` : selector)
        }
        return element(selector)
    }

    const mockDevice = {
        index: 1,
        name: "Test device",
        features: new Map([[0, {
            index: 0,
            name: "Main",
            hasOutput: (type) => supported && type === buttplug.OutputType.Constrict,
            output: () => ({ valueRange: [0, 1] }),
        }]]),
        hasOutput: (type) => supported && type === buttplug.OutputType.Constrict,
        runOutput: async (command) => outputs.push(command),
        stop: async () => {},
    }
    const context = vm.createContext({
        window: { $, SillyTavern: { getContext: () => ({ registerFunctionTool: (value) => { tool = value } }) } },
        registerIntifaceDeviceTool,
        createIntifaceDeviceAction,
        validateIntifaceArguments,
        localStorage: { getItem: (key) => storage.get(key) ?? null },
        document: { querySelectorAll: () => [] },
        console,
        setTimeout: (callback) => { const id = ++timerId; timers.set(id, callback); return id },
        clearTimeout: (id) => timers.delete(id),
        clearInterval() {},
    })
    const script = readFileSync(new URL("../script.js", import.meta.url), "utf8")
        .replace(/^import .*$/gm, "")
    vm.runInContext(`${script}
        buttplug = injectedButtplug;
        client = { connected: true };
        device = injectedDevice;
        globalThis.testApi = { handleDeviceAdded, handleDeviceRemoved, executeCommand, executeAnalysisDeviceCommand, handleLinearPattern, stopActions, stopAllNow, REGEX_PATTERNS, getClient: () => client, getConnectedDeviceInfo, getPossibleDeviceFeatures };
    `, Object.assign(context, { injectedButtplug: buttplug, injectedDevice: mockDevice }))
    return { api: context.testApi, tool, element, elements, mockDevice, outputs, timers, storage }
}

test("device inventory reports advertised outputs and identifies unsupported catalog entries", () => {
    const { api } = createHarness()

    assert.deepEqual(JSON.parse(JSON.stringify(api.getConnectedDeviceInfo())), [{
        index: 1,
        name: "Test device",
        active: true,
        supportedOperations: ["constrict"],
        features: [{
            index: 0,
            name: "Main",
            outputs: [{ type: "Constrict", valueRange: [0, 1] }],
        }],
    }])
    const catalog = api.getPossibleDeviceFeatures()
    assert.equal(catalog.find((feature) => feature.type === "Constrict").supportedByConnectedDevices, true)
    assert.equal(catalog.find((feature) => feature.type === "Vibrate").supportedByConnectedDevices, false)
})

test("device inventory exposes advertised descriptors, ranges, and inputs", () => {
    const { api, mockDevice } = createHarness()
    const feature = mockDevice.features.get(0)
    feature.descriptor = "Pressure actuator"
    feature.output = () => ({ valueRange: [0, 100], durationRange: [100, 5000] })
    feature.inputs = new Map([[0, { type: "Battery", valueRange: [0, 100], commands: ["Read"] }]])
    const info = JSON.parse(JSON.stringify(api.getConnectedDeviceInfo()))[0].features[0]
    assert.equal(info.name, "Pressure actuator")
    assert.deepEqual(info.outputs, [{ type: "Constrict", valueRange: [0, 100], durationRange: [100, 5000] }])
    assert.deepEqual(info.inputs, [{ type: "Battery", valueRange: [0, 100], commands: ["Read"] }])
})

test("tool selects a compatible device or the explicitly requested device", async () => {
    const { api, tool, mockDevice, outputs } = createHarness()
    const otherOutputs = []
    const other = {
        index: 2, name: "Other", features: new Map(),
        hasOutput: (type) => type === buttplug.OutputType.Vibrate,
        runOutput: async (output) => otherOutputs.push(output),
        stop: async () => {},
    }
    await api.handleDeviceAdded(mockDevice)
    await api.handleDeviceAdded(other)
    otherOutputs.length = 0

    const auto = JSON.parse(await tool.action({ operation: "constrict", intensity: 30 }))
    assert.equal(auto.device_index, 1)
    assert.equal(outputs.at(-1).percent, 0.3)
    assert.equal(otherOutputs.length, 0)

    const selected = JSON.parse(await tool.action({ operation: "vibrate", intensity: 40, device_index: 2 }))
    assert.equal(selected.device_index, 2)
    assert.equal(otherOutputs.at(-1).percent, 0.4)
    await assert.rejects(tool.action({ operation: "constrict", intensity: 30, device_index: 2 }), /does not support/)
    await assert.rejects(tool.action({ operation: "constrict", intensity: 30, device_index: 99 }), /not connected/)
    await assert.rejects(tool.action({ operation: "rotate", intensity: 30 }), /No connected device supports/)
})

test("a scheduled pattern stays on its selected device when another device appears", async () => {
    const { api, tool, mockDevice, outputs, timers } = createHarness()
    const otherOutputs = []
    await api.handleDeviceAdded(mockDevice)
    await tool.action({ operation: "constrict", pattern: [10, 20], interval: 10, loop: 1, device_index: 1 })
    await api.handleDeviceAdded({
        index: 2, name: "Other", features: new Map(),
        hasOutput: (type) => type === buttplug.OutputType.Constrict,
        runOutput: async (output) => otherOutputs.push(output),
        stop: async () => {},
    })
    const [id, callback] = timers.entries().next().value
    timers.delete(id)
    await callback()
    assert.equal(outputs.at(-1).percent, 0.2)
    assert.equal(otherOutputs.length, 0)
    api.stopActions()
})

test("automatic selection prefers the active compatible device and explicit selection overrides it", async () => {
    const { api, tool, mockDevice, outputs } = createHarness()
    const otherOutputs = []
    let stops = 0
    await api.handleDeviceAdded(mockDevice)
    await api.handleDeviceAdded({
        index: 2, name: "Other", features: new Map(),
        hasOutput: (type) => type === buttplug.OutputType.Constrict,
        runOutput: async (output) => otherOutputs.push(output),
        stop: async () => { stops++ },
    })

    const auto = JSON.parse(await tool.action({ operation: "constrict", intensity: 30 }))
    assert.equal(auto.device_index, 2)
    assert.equal(otherOutputs.at(-1).percent, 0.3)
    const explicit = JSON.parse(await tool.action({ operation: "constrict", intensity: 40, device_index: 1 }))
    assert.equal(explicit.device_index, 1)
    assert.equal(outputs.at(-1).percent, 0.4)
    assert.equal(otherOutputs.length, 1)
    assert.equal(stops, 0)
})

test("explicit selection routes each output type to the selected device", async () => {
    const { api, tool, mockDevice, outputs } = createHarness()
    const otherOutputs = []
    const types = [buttplug.OutputType.Vibrate, buttplug.OutputType.Oscillate, buttplug.OutputType.Rotate, buttplug.OutputType.HwPositionWithDuration]
    await api.handleDeviceAdded({
        index: 2, name: "Other", features: new Map(),
        hasOutput: (type) => types.includes(type),
        runOutput: async (output) => otherOutputs.push(output),
    })

    await api.handleDeviceAdded(mockDevice)
    otherOutputs.length = 0

    for (const operation of ["vibrate", "oscillate", "rotate"]) {
        await tool.action({ operation, intensity: 30, device_index: 2 })
    }
    await tool.action({ operation: "linear_pattern", device_index: 2, segments: [{ start: 0, end: 100, durations: [500], loop: 1 }] })
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(otherOutputs.map((output) => output.outputType), [
        buttplug.OutputType.Vibrate,
        buttplug.OutputType.Oscillate,
        buttplug.OutputType.Rotate,
        buttplug.OutputType.HwPositionWithDuration,
    ])
    assert.equal(outputs.length, 0)
    api.stopActions()
})

test("failed initial scalar patterns identify the selected device", async () => {
    const { tool, mockDevice } = createHarness()
    mockDevice.hasOutput = (type) => [buttplug.OutputType.Oscillate, buttplug.OutputType.Rotate].includes(type)
    mockDevice.runOutput = async () => { throw new Error("transport rejected output") }
    for (const operation of ["oscillate", "rotate"]) {
        await assert.rejects(
            tool.action({ operation, device_index: 1, pattern: [30], interval: 100, loop: 1 }),
            /Device index 1 \(Test device\) rejected.*transport rejected output/,
        )
    }
})

test("analysis mode prevents character tool calls", () => {
    const { tool, storage } = createHarness()
    assert.equal(tool.shouldRegister(), true)
    storage.set("intiface-control-mode", "analysis")
    assert.equal(tool.shouldRegister(), false)
    assert.throws(() => tool.action({ operation: "stop" }), /configured for chat analysis/)
})

test("analysis validates and rejects stale commands without stopping output", async () => {
    const { api, outputs } = createHarness()
    let stops = 0
    api.getClient().stopAllDevices = async () => { stops++ }
    await assert.rejects(api.executeAnalysisDeviceCommand({ operation: "constrict", pattern: [101], interval: 1000, loop: 1 }, () => true), /between/)
    assert.equal(stops, 0)
    assert.equal(await api.executeAnalysisDeviceCommand({ operation: "constrict", pattern: [30], interval: 1000, loop: 1 }, () => false), false)
    assert.equal(stops, 0)
    assert.equal(outputs.length, 0)
})

test("global stop reports a device server failure to the tool caller", async () => {
    const { api, tool } = createHarness()
    api.getClient().stopAllDevices = async () => { throw new Error("stop failed") }
    await assert.rejects(tool.action({ operation: "stop" }), /stop failed/)
})

test("patterns on two devices run concurrently and replacement and stops are isolated", async () => {
    const { api, tool, mockDevice, outputs, timers } = createHarness()
    const otherOutputs = []
    let otherStops = 0
    let globalStops = 0
    const other = {
        index: 2, name: "Other", features: new Map(),
        hasOutput: (type) => type === buttplug.OutputType.Constrict,
        runOutput: async (output) => otherOutputs.push(output),
        stop: async () => { otherStops++ },
    }
    api.getClient().stopAllDevices = async () => { globalStops++ }
    await api.handleDeviceAdded(mockDevice)
    await api.handleDeviceAdded(other)
    await tool.action({ operation: "constrict", device_index: 1, pattern: [10, 20], interval: 100, loop: 2 })
    await api.executeAnalysisDeviceCommand({ operation: "constrict", device_index: 2, pattern: [30, 40], interval: 100, loop: 2 }, () => true)
    assert.equal(timers.size, 2)
    assert.equal(globalStops, 0)
    await tool.action({ operation: "constrict", device_index: 1, intensity: 50 })
    assert.equal(timers.size, 1)
    const [id, callback] = timers.entries().next().value
    timers.delete(id)
    await callback()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(outputs.at(-1).percent, 0.5)
    assert.equal(otherOutputs.at(-1).percent, 0.4)
    assert.equal(otherStops, 0)
    await tool.action({ operation: "constrict", device_index: 1, pattern: [10, 20], interval: 100, loop: 2 })
    assert.equal(timers.size, 2)
    await tool.action({ operation: "stop", device_index: 2 })
    assert.equal(otherStops, 1)
    assert.equal(timers.size, 1)
    await tool.action({ operation: "stop" })
    assert.equal(globalStops, 1)
    assert.equal(timers.size, 0)
})

test("removing one device leaves the other device pattern running", async () => {
    const { api, tool, mockDevice, outputs, timers } = createHarness()
    const other = {
        index: 2, name: "Other", features: new Map(),
        hasOutput: (type) => type === buttplug.OutputType.Constrict,
        runOutput: async () => {},
        stop: async () => {},
    }
    await api.handleDeviceAdded(mockDevice)
    await api.handleDeviceAdded(other)
    await tool.action({ operation: "constrict", device_index: 1, pattern: [10, 20], interval: 100, loop: 1 })
    await tool.action({ operation: "constrict", device_index: 2, pattern: [30, 40], interval: 100, loop: 1 })
    api.handleDeviceRemoved(other)
    assert.equal(timers.size, 1)
    const [id, callback] = timers.entries().next().value
    timers.delete(id)
    await callback()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(outputs.at(-1).percent, 0.2)
    api.stopActions()
})

test("refreshing the surviving device does not send an initialization zero", async () => {
    const { api, mockDevice, outputs } = createHarness()
    mockDevice.hasOutput = (type) => type === buttplug.OutputType.Vibrate
    mockDevice.features.get(0).hasOutput = (type) => type === buttplug.OutputType.Vibrate
    mockDevice.features.get(0).runOutput = async (output) => outputs.push(output)
    await api.handleDeviceAdded(mockDevice)
    assert.equal(outputs.length, 1)
    const other = { index: 2, name: "Other", features: new Map(), hasOutput: () => false, runOutput: async () => {} }
    await api.handleDeviceAdded(other)
    outputs.length = 0
    api.handleDeviceRemoved(other)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(outputs.length, 0)
})

test("a linear pattern plays exactly the requested number of movements", async () => {
    const { api, outputs, timers } = createHarness()
    api.handleLinearPattern({ segments: [{ start: 0, end: 100, durations: [1000], loop: 1 }] })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(outputs.length, 1)
    const [id, callback] = [...timers.entries()][0]
    timers.delete(id)
    await callback()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(outputs.length, 1)
    assert.equal(timers.size, 0)
})

test("stopping an in-flight vibration does not schedule another step", async () => {
    const { api, tool, mockDevice, timers } = createHarness()
    let finishOutput
    mockDevice.hasOutput = (type) => type === buttplug.OutputType.Vibrate
    mockDevice.runOutput = () => new Promise((resolve) => { finishOutput = resolve })
    const pending = tool.action({ operation: "vibrate", pattern: [40], interval: 1000, loop: 1 })
    api.stopActions()
    finishOutput()
    await pending
    assert.equal(timers.size, 0)
})

test("constrict control is shown only when supported and manual output respects the limit", async () => {
    const harness = createHarness()
    harness.element("#intiface-max-constrict-input").val("30")
    await harness.api.handleDeviceAdded({
        index: 1, name: "Test", features: new Map(),
        hasOutput: (type) => type === buttplug.OutputType.Constrict,
        runOutput: async (output) => harness.outputs.push(output),
    })
    assert.ok(harness.element("#device-1").children.includes(harness.element("#constrict-controls")))
    const slider = harness.element("#constrict-slider")
    slider.val(80)
    await slider.handlers.input()
    assert.equal(harness.outputs[0].outputType, buttplug.OutputType.Constrict)
    assert.equal(harness.outputs[0].percent, 0.3)

    const unsupported = createHarness(false)
    await unsupported.api.handleDeviceAdded({
        index: 1, name: "Test", features: new Map(), hasOutput: () => false,
    })
    assert.ok(!unsupported.element("#device-1").children.includes(unsupported.element("#constrict-controls")))
    await assert.rejects(unsupported.tool.action({ operation: "constrict", intensity: 30 }), /supports/)
})

test("function tool and legacy commands send capped constriction and stop patterns", async () => {
    const { api, tool, element, outputs, timers } = createHarness()
    element("#intiface-max-constrict-input").val("40")
    assert.ok(tool.parameters.properties.operation.enum.includes("constrict"))
    await tool.action({ operation: "constrict", intensity: 80 })
    assert.equal(outputs.at(-1).percent, 0.4)
    await assert.rejects(tool.action({ operation: "constrict", intensity: 101 }), /intensity/)
    await assert.rejects(tool.action({ operation: "constrict", pattern: [[10]], interval: 10 }), /motor arrays/)

    const match = api.REGEX_PATTERNS.CONSTRICT_MULTI.exec('"CONSTRICT": {"pattern":[20,80],"interval":10,"loop":1}')
    assert.ok(match)
    await api.executeCommand({ type: "CONSTRICT_MULTI", captures: match })
    assert.equal(outputs.at(-1).percent, 0.2)
    let [id, callback] = timers.entries().next().value
    timers.delete(id)
    await callback()
    assert.equal(outputs.at(-1).percent, 0.4)
    ;[id, callback] = timers.entries().next().value
    timers.delete(id)
    await callback()
    assert.equal(outputs.at(-1).percent, 0)
    assert.equal(timers.size, 0)

    const single = api.REGEX_PATTERNS.CONSTRICT_SINGLE.exec('"CONSTRICT": 25')
    await api.executeCommand({ type: "CONSTRICT_SINGLE", captures: single })
    assert.equal(outputs.at(-1).percent, 0.25)

    await tool.action({ operation: "constrict", pattern: [10, 20], interval: 10 })
    assert.equal(timers.size, 1)
    api.stopActions()
    assert.equal(timers.size, 0)
})

test("manual stop cancels a running constriction pattern and sends zero", async () => {
    const harness = createHarness()
    await harness.api.handleDeviceAdded(harness.mockDevice)
    await harness.tool.action({ operation: "constrict", pattern: [10, 20], interval: 10 })
    const stop = [...harness.elements.entries()].find(([key]) => key.includes("intiface-stop-constrict-btn") && key.startsWith("<"))[1]
    await stop.handlers.click()
    assert.equal(harness.timers.size, 0)
    assert.equal(harness.outputs.at(-1).percent, 0)
})

test("stopping while an output is in flight does not schedule another pattern step", async () => {
    const { api, tool, mockDevice, timers } = createHarness()
    let finishOutput
    mockDevice.runOutput = () => new Promise((resolve) => { finishOutput = resolve })
    const action = tool.action({ operation: "constrict", pattern: [10, 20], interval: 10 })
    api.stopActions()
    finishOutput()
    await action
    assert.equal(timers.size, 0)
})
