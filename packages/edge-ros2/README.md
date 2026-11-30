# @totemsdk/edge-ros2

Edge runtime adapter for ROS 2 — robotics, DDS middleware, typed topics.

## Install

```bash
npm install @totemsdk/edge-ros2
```

## Design

This package does **not** import `rclnodejs`, `rclcpp`, or any ROS 2 client library. All DDS/ROS behaviour is injected via `Ros2TransportPort`. The package handles topic subscription, service calls, action goals (RFC-026) and proof generation.

## Quick start

```ts
import { createEdgeRuntime, createEdgeDevice, createCapabilitySet } from '@totemsdk/edge';
import { createRos2Gateway, createRos2SensorBridge } from '@totemsdk/edge-ros2';
import type { Ros2TransportPort } from '@totemsdk/edge-ros2';

// 1. Implement Ros2TransportPort (e.g. using rclnodejs)
const transport: Ros2TransportPort = {
  async init(args) { /* initialise ROS 2 context */ },
  async shutdown() { /* shutdown */ },
  async createPublisher(topic, messageType) { /* create publisher */ return { async publish(msg) {}, async destroy() {} }; },
  async createSubscription(topic, messageType, handler) { /* create subscription */ return { async destroy() {} }; },
  async createClient(service, serviceType) { /* create service client */ return { async call(req, timeout) { return { data: new Uint8Array(), type: '', receivedAt: Date.now() }; }, async destroy() {} }; },
  async createService(service, serviceType, handler) { /* create service server */ return { async destroy() {} }; },
  onError(handler) { return () => {}; },
};

// 2. Wire into Edge runtime
const runtime = createEdgeRuntime({
  deviceId: 'ros2-gateway-01',
  capabilities: createCapabilitySet(['transport:ros2', 'proof:create']),
  ports: { /* proof port */ },
});

// 3. Create gateway with topic subscriptions
const gateway = createRos2Gateway({
  runtime,
  transport,
  nodeName: 'totem_edge_node',
  subscriptions: [
    { topic: '/sensors/temperature', messageType: 'sensor_msgs/msg/Temperature', sensorId: 'temp-sensor' },
    { topic: '/odom', messageType: 'nav_msgs/msg/Odometry', sensorId: 'odometry' },
  ],
});
await gateway.start();
// Topic messages are automatically sent to the proof port

// 4. Publish a message
const pub = await gateway.createPublisher('/cmd_vel', 'geometry_msgs/msg/Twist');
await pub.publish({ data: new TextEncoder().encode('...'), type: 'geometry_msgs/msg/Twist', receivedAt: Date.now() });

// 5. Call a service
const result = await gateway.callService('/get_pose', 'nav_msgs/srv/GetPose', { data: new Uint8Array(), type: 'nav_msgs/srv/GetPose_Request', receivedAt: Date.now() });

// 6. Send an action goal (RFC-026). Pass the operation id as the goal id so a
//    reconnect can re-attach instead of re-sending.
await gateway.sendAction('/navigate_to_pose', 'nav2_msgs/action/NavigateToPose', goalMessage, {
  goalId: 'operation-42',
});
const feedback = await gateway.getFeedback('/navigate_to_pose', 'nav2_msgs/action/NavigateToPose', 'operation-42');
const attachment = await gateway.attachAction('/navigate_to_pose', 'nav2_msgs/action/NavigateToPose', 'operation-42');

// 7. Or use the sensor bridge with field extraction
const bridge = createRos2SensorBridge({
  runtime,
  transport,
  gateway,
  bindings: [
    {
      sensorId: 'battery-voltage',
      topic: '/battery_state',
      messageType: 'sensor_msgs/msg/BatteryState',
      dataType: 'voltage',
      unit: 'V',
      fieldExtractor: (msg) => {
        // Extract voltage field from serialised message
        return new DataView(msg.data.buffer).getFloat32(0, true);
      },
    },
  ],
});
await bridge.start();
```

## Transport port

| Method | Description |
|--------|-------------|
| `init(args?)` | Initialise ROS 2 context |
| `shutdown()` | Shutdown ROS 2 context |
| `createPublisher(topic, type)` | Create a publisher on a typed topic |
| `createSubscription(topic, type, handler)` | Create a subscription on a typed topic |
| `createClient(service, type)` | Create a service client |
| `createService(service, type, handler)` | Create a service server |
| `createActionClient?(action, type)` | Create an action client (optional; without it topics/services still work) |
| `onError(handler)` | Register handler for node errors |

## Actions (RFC-026)

`Ros2ActionClient` is goal-based and durable: `sendGoal` returns a goal id, feedback and results are polled separately, `cancel` is best-effort, and `attach(goalId)` re-establishes interest in an in-flight goal after a DDS reconnect or host restart. The gateway exposes `sendAction`, `getFeedback`, `getResult`, `cancelAction` and `attachAction`. Nothing here authorizes a goal — that is the governed profile's job.

## Governed Nav2 profile (`@totemsdk/edge-ros2/governed`)

`createNav2Definitions()` returns `@totemsdk/act-core` definitions for:

| Kind | Nav2 action | Effect | Failure mode |
|------|-------------|--------|--------------|
| `nav:navigateToPose` | `NavigateToPose` | write | `fail-safe` (zero velocity) |
| `nav:followWaypoints` | `FollowWaypoints` | write | `fail-safe` |
| `nav:cancelGoal` | action cancel | write | `fail-safe` |
| `nav:readPose` | TF (`/tf`) | read | `fail-silent` |

Goals may only target registered destinations; a plan is an ordered, digest-bound set of destination keys. The adapter refuses a speed above the destination/plan ceiling or a plan digest that does not match, emits RFC-023 physical effects (speed, duration, envelope), and reports `confirmed` only after the action succeeded **and** TF shows the robot inside the arrival tolerance. A reconnect re-attaches to the same goal id and never re-sends it; a forgotten goal is reported `unknown`.

```ts
import {
  createJsonNav2Codec,
  createNav2Definitions,
  createWaypointPlan,
} from '@totemsdk/edge-ros2/governed';

const definitions = createNav2Definitions({
  transport,
  site: 'site-1',
  robots: [{ robotId: 'R1', maxSpeedMetresPerSecond: '1.5', maxDurationSeconds: '600' }],
  destinations: [
    { destinationId: 'dock', frameId: 'map', x: '1', y: '2', yaw: '0', maxSpeedMetresPerSecond: '1' },
  ],
  plans: [createWaypointPlan({ planId: 'p1', destinations: ['dock'] })],
  codec: createJsonNav2Codec(), // or a CDR codec from your DDS integration
});
```

`createJsonNav2Codec()` is the reference codec: it suits simulation and transports that negotiate JSON payloads. A production rclnodejs/Cyclone integration supplies a CDR codec for the same `Nav2Codec` port; the governed layer does not change.

## Capabilities

- `transport:ros2` — required for ROS 2 transport

## License

Apache-2.0 — see [LICENSE](./LICENSE) and [NOTICE](./NOTICE).


## Testing

Tests live outside the published package in `tests/unit/edge-ros2/`. Package `test:*` scripts are repository delegates; tests are not shipped.

ROS 2 simulator integration: `npm run test:integration` exercises topics, publishers, subscriptions, service calls/timeouts, proofs and teardown against an injected transport, plus the RFC-026 action/Nav2 profile: the `runNav2Conformance` harness, acceptance-vs-completion, cancel semantics, reconnect/attach and the zero-velocity safe state against a deterministic simulated Nav2 action server. A real DDS/ROS 2 container is not claimed.
