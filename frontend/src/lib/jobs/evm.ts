// EVM steps on the GenLayer Testnet Chain (chain 4221, the EVM chain under Bradbury), signed by the
// Bradbury relayer like every other Bradbury step. Server-only. Faked in tests through EvmClient.

import {
  TransactionReceiptNotFoundError,
  WaitForTransactionReceiptTimeoutError,
  type Address,
  type Hash,
} from "viem";
import { bradburyPublicClient, bradburyRelayerWallet } from "./chain";
import { evmFunction } from "./evmAbi";

/** A call may use at most this much gas (bounds what one step can cost the job's pool). */
export const EVM_GAS_CAP = BigInt(1_000_000);

export interface EvmBlock {
  number: bigint;
  timestamp: bigint;
  baseFeePerGas: bigint | null;
}

export interface EvmReceipt {
  status: "success" | "reverted";
  blockNumber: bigint;
  gasUsed: bigint;
  effectiveGasPrice: bigint;
}

export interface EvmCall {
  address: Address;
  method: string;
  args: unknown[];
}

export interface EvmClient {
  /** Reads at the latest block; returns the value and that block. */
  read(c: EvmCall): Promise<{ value: unknown; block: EvmBlock }>;
  /** Sends the call (value 0); returns the hash and the base fee of the latest block at sending. */
  send(c: EvmCall): Promise<{ hash: Hash; baseFeePerGas: bigint | null }>;
  /** The receipt, waiting up to `timeoutMs` (0 = look once); null when not mined yet. */
  receipt(hash: Hash, timeoutMs: number): Promise<EvmReceipt | null>;
}

export function evmClient(): EvmClient {
  const pub = bradburyPublicClient();
  let wallet: ReturnType<typeof bradburyRelayerWallet> | null = null;
  const latest = async (): Promise<EvmBlock> => {
    const b = await pub.getBlock({ blockTag: "latest" });
    return { number: b.number, timestamp: b.timestamp, baseFeePerGas: b.baseFeePerGas ?? null };
  };
  return {
    async read({ address, method, args }) {
      const fn = evmFunction(method, true);
      const block = await latest();
      const value = await pub.readContract({ address, abi: [fn], functionName: fn.name, args, blockNumber: block.number });
      return { value, block };
    },
    async send({ address, method, args }) {
      const fn = evmFunction(method, false);
      wallet ??= bradburyRelayerWallet();
      const account = wallet.account;
      const [estimate, block] = await Promise.all([
        pub.estimateContractGas({ address, abi: [fn], functionName: fn.name, args, account }),
        latest(),
      ]);
      if (estimate > EVM_GAS_CAP) throw new Error(`gas estimate ${estimate} is above the ${EVM_GAS_CAP} cap for one step`);
      const gas = (estimate * BigInt(125)) / BigInt(100);
      const hash = await wallet.writeContract({
        address, abi: [fn], functionName: fn.name, args, value: BigInt(0), chain: wallet.chain, account,
        gas: gas > EVM_GAS_CAP ? EVM_GAS_CAP : gas,
      });
      return { hash, baseFeePerGas: block.baseFeePerGas };
    },
    async receipt(hash, timeoutMs) {
      try {
        const r =
          timeoutMs > 0
            ? await pub.waitForTransactionReceipt({ hash, timeout: timeoutMs, pollingInterval: 250, retryCount: 0 })
            : await pub.getTransactionReceipt({ hash });
        return { status: r.status, blockNumber: r.blockNumber, gasUsed: r.gasUsed, effectiveGasPrice: r.effectiveGasPrice };
      } catch (e) {
        if (e instanceof WaitForTransactionReceiptTimeoutError || e instanceof TransactionReceiptNotFoundError) return null;
        throw e;
      }
    },
  };
}
