import type { Wire } from "./generated/wire";

/** Replica and checkpoint identity used to isolate confirmed changes. */
export type Binding = {
  local: string;
  remote: Wire["MutationEnvelopeV1"]["identity"]["destination"];
  epoch: string;
  device: string;
  incarnation: string;
  last_sequence: number;
};

/**
 * Name the confirmed replica independently of the optimistic local state.
 * @param binding - Complete identity of the replicated projection.
 * @returns Ordered namespace components for its checkpoint.
 */
export function confirmedScope(binding: Binding) {
  return [
    "confirmed",
    binding.local,
    binding.remote.server,
    binding.remote.account,
    binding.remote.library,
    binding.epoch,
    binding.device,
    binding.incarnation,
  ];
}
