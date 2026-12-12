/**
 * SDK-internal request header carrying an operation correlation key (see
 * `TelemetryHttpStartEvent.operationKey`). Never sent to the server: the `/effect` client
 * strips it in its transport. Kept in its own dependency-free module so importing it does
 * not pull the telemetry runtime into a bundle.
 */
export const OPERATION_KEY_HEADER = 'x-camunda-sdk-operation-key';
