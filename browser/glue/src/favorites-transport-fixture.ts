const uuid = "550e8400-e29b-41d4-a716-446655440000";
export const remote = {
  server: "server:" + uuid,
  account: "account:" + uuid,
  library: "library:" + uuid,
};
export const identity = {
  ...remote,
  device: "device:" + uuid,
  epoch: "incarnation:" + uuid,
};
export const binding = {
  remote,
  local: remote.library,
  device: identity.device,
  epoch: identity.epoch,
  incarnation: identity.epoch,
  last_sequence: 0,
};
export const assignment = {
  item: "item:" + uuid,
  generation: 1,
  expected_revision: 0,
  favorite: true,
};
export const entry = {
  item: assignment.item,
  generation: 1,
  revision: 1,
  favorite: true,
};
export const capability = {
  version: "v1",
  server: remote.server,
  library: remote.library,
  epoch: identity.epoch,
  features: ["favorites_v1"],
};
export const ambiguousCapabilities = [
  JSON.stringify(capability).replace(
    '"features":',
    '"features":[],"features":',
  ),
  JSON.stringify(capability).replace(
    '"library":',
    '"library":"different","library":',
  ),
];
export const page = {
  destination: remote,
  epoch: identity.epoch,
  after: 0,
  entries: [entry],
  more: false,
};
export const receipt = { destination: remote, epoch: identity.epoch, entry };
