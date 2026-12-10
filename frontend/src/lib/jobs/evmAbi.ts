// EVM steps (types.ts "evm-write" / "evm-read"): parsing their Solidity signatures. Pure and
// client-safe: validation (spec.ts), the executor and the job editor share it.

import { parseAbiItem, type AbiFunction } from "viem";
import type { Step } from "./types";

export const MAX_SIGNATURE = 300;

export const isEvmKind = (k: string): k is "evm-write" | "evm-read" => k === "evm-write" || k === "evm-read";
/** Steps that sign nothing (GenLayer and EVM reads). */
export const isReadKind = (k: string) => k === "read" || k === "evm-read";
/** Steps that send a transaction. */
export const signs = (s: Pick<Step, "kind">) => !isReadKind(s.kind);

/**
 * The ABI function for a step's `method`. Reads need return types and are called as views;
 * writes must not be view or pure. Throws an Error that says what is wrong.
 */
export function evmFunction(method: string, read: boolean): AbiFunction {
  const sig = method.trim().replace(/^function\s+/, "");
  if (!sig || sig.length > MAX_SIGNATURE) throw new Error("method must be a Solidity signature like transfer(address,uint256)");
  let src = `function ${sig}`;
  if (read && !/\b(view|pure)\b/.test(sig)) src = src.replace(/\)\s*returns\b/, ") view returns");
  let item;
  try {
    item = parseAbiItem(src);
  } catch {
    throw new Error(`"${sig}" is not a Solidity function signature, e.g. ${read ? "balanceOf(address) returns (uint256)" : "transfer(address,uint256)"}`);
  }
  if (item.type !== "function") throw new Error(`"${sig}" is not a function`);
  if (read && item.outputs.length === 0) throw new Error(`"${sig}" needs its return types, e.g. "... returns (uint256)"`);
  if (!read && (item.stateMutability === "view" || item.stateMutability === "pure")) {
    throw new Error(`"${sig}" is a view: use an EVM read step`);
  }
  if (!read && item.stateMutability === "payable") throw new Error(`"${sig}" is payable: a step cannot send GEN`);
  return item;
}
