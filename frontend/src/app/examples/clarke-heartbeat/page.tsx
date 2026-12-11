import type { Metadata } from "next";
import { HeartbeatDashboard } from "@/components/heartbeat/HeartbeatDashboard";

export const metadata: Metadata = {
  title: "Live example: Clarke Heartbeat",
  description:
    "The Bradbury Heartbeat's checks on GenLayer Testnet Clarke: five actions on two contracts every hour, graded on-chain against answers we know in advance, with an appeal every 5th run.",
};

export default function ClarkeHeartbeatPage() {
  return <HeartbeatDashboard net="clarke" />;
}
