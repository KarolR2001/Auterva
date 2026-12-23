import { Archive, CircleCheck, EyeOff, FileText, type LucideIcon } from "lucide-react";

import { statusLabels, type VehicleStatus } from "./fleet-api";
import styles from "./vehicle-status-badge.module.css";

const looks: Record<VehicleStatus, { Icon: LucideIcon; tone: string }> = {
  DRAFT: { Icon: FileText, tone: styles.draft }, PUBLISHED: { Icon: CircleCheck, tone: "" },
  UNPUBLISHED: { Icon: EyeOff, tone: styles.hidden }, ARCHIVED: { Icon: Archive, tone: styles.archived } };

/** Publication status of a vehicle: the same icon, word and tone on the list, in the calendar and in the form. */
export function VehicleStatusBadge({ status, label = statusLabels[status] }: { status: VehicleStatus; label?: string }) {
  const { Icon, tone } = looks[status];
  return <span className={`${styles.badge} ${tone}`}><Icon aria-hidden="true" size={16} />{label}</span>;
}
