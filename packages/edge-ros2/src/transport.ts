/**
 * ROS 2 transport port — injected by the caller.
 *
 * ROS 2 uses DDS (Data Distribution Service) middleware for discovery,
 * publish/subscribe, and service calls. The caller provides the DDS
 * implementation (eProsima Fast DDS, Cyclone DDS, or rmw layer).
 */

export interface Ros2TransportPort {
  /** Initialise the ROS 2 context. */
  init(args?: string[]): Promise<void>;
  /** Shutdown the ROS 2 context. */
  shutdown(): Promise<void>;
  /** Create a publisher on a typed topic. */
  createPublisher(topic: string, messageType: string): Promise<Ros2Publisher>;
  /** Create a subscription on a typed topic. */
  createSubscription(topic: string, messageType: string, handler: (msg: Ros2Message) => void): Promise<Ros2Subscription>;
  /** Create a service client. */
  createClient(service: string, serviceType: string): Promise<Ros2Client>;
  /** Create a service server. */
  createService(service: string, serviceType: string, handler: (request: Ros2Message) => Promise<Ros2Message>): Promise<Ros2Server>;
  /**
   * Create an action client (RFC-026). Optional: a transport without it can
   * still serve topics and services, but cannot offer action definitions.
   */
  createActionClient?(action: string, actionType: string): Promise<Ros2ActionClient>;
  /** Register handler for node errors. */
  onError(handler: (err: Error) => void): () => void;
}

/** ROS 2 action terminal/non-terminal status (RFC-026 §5.1). */
export type Ros2ActionStatus =
  | 'accepted'
  | 'executing'
  | 'canceling'
  | 'succeeded'
  | 'aborted'
  | 'canceled'
  | 'unknown';

/** A goal sent to an action server. `id` is the client-side correlation id. */
export interface Ros2ActionGoal {
  /** Client-chosen goal id; the adapter derives it from the operation id. */
  id: string;
  /** Action name, e.g. `/navigate_to_pose`. */
  action: string;
  /** Action type, e.g. `nav2_msgs/action/NavigateToPose`. */
  actionType: string;
  /** Serialised goal payload. */
  goal: Ros2Message;
}

/** Progress reported by an action server. */
export interface Ros2ActionProgress {
  /** Completion fraction in `[0, 1]`, when the action reports one. */
  fraction?: number;
  /** Remaining distance in metres (decimal string), Nav2-style. */
  remainingMetres?: string;
  detail?: string;
}

export interface Ros2ActionFeedback {
  goalId: string;
  status: Ros2ActionStatus;
  progress?: Ros2ActionProgress;
  /** Timestamp of the feedback observation. */
  at: number;
}

export interface Ros2ActionResult {
  goalId: string;
  status: Ros2ActionStatus;
  result?: Ros2Message;
}

/**
 * Action client owned by the injected transport (RFC-026 §5.1).
 *
 * `attach` must not create a second goal: it re-establishes interest in an
 * existing goal id after a DDS reconnect or host restart.
 */
export interface Ros2ActionClient {
  sendGoal(goal: Ros2ActionGoal): Promise<{ goalId: string }>;
  getFeedback(goalId: string): Promise<Ros2ActionFeedback | undefined>;
  getResult(goalId: string, timeoutMs?: number): Promise<Ros2ActionResult | undefined>;
  /** Best-effort cancellation; the outcome stays unresolved until observed. */
  cancel(goalId: string): Promise<void>;
  /** Re-attach to an in-flight goal after reconnect/restart. */
  attach(goalId: string): Promise<Ros2ActionFeedback | undefined>;
  destroy(): Promise<void>;
}

export interface Ros2Publisher {
  publish(message: Ros2Message): Promise<void>;
  destroy(): Promise<void>;
}

export interface Ros2Subscription {
  destroy(): Promise<void>;
}

export interface Ros2Client {
  call(request: Ros2Message, timeoutMs?: number): Promise<Ros2Message>;
  destroy(): Promise<void>;
}

export interface Ros2Server {
  destroy(): Promise<void>;
}

export interface Ros2Message {
  /** Serialised message bytes (CDR or custom serialisation). */
  data: Uint8Array;
  /** Message type name (e.g. "sensor_msgs/msg/Image"). */
  type: string;
  /** Source node name. */
  sourceNode?: string;
  /** ROS timestamp (nanoseconds since epoch). */
  timestamp?: bigint;
  /** Frame ID for TF transforms. */
  frameId?: string;
  /** Timestamp of receipt. */
  receivedAt: number;
}
