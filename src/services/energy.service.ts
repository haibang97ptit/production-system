import { findMachinePower } from '../config/machine-power';

/**
 * Điện năng ƯỚC TÍNH của 1 lần chạy = công suất danh định (kW) × thời gian máy chạy (giờ).
 *
 * Thời gian máy chạy = tổng thời gian các step (nếu có), không phải từ đầu đến cuối lần chạy:
 * VD máy BMAX chạy 1 batch qua 3 ngày, tắt máy qua đêm → chỉ tính lúc máy bật.
 * Máy không có step → dùng thời gian cả lần chạy.
 *
 * Công suất danh định là mức tối đa → kết quả là mức trần, thực tế thường thấp hơn.
 */
export interface RunEnergy {
  assetId: string;
  ratedPowerKw: number;
  runningSeconds: number;
  runningHours: number;
  energyKwh: number;
}

export function computeRunEnergy(run: {
  machineType: string;
  durationSeconds: number;
  steps?: { durationSeconds: number }[];
}): RunEnergy | null {
  const power = findMachinePower(run.machineType);
  if (!power) return null;

  const runningSeconds =
    run.steps && run.steps.length > 0
      ? run.steps.reduce((sum, s) => sum + Math.max(0, s.durationSeconds), 0)
      : run.durationSeconds;
  const runningHours = runningSeconds / 3600;

  return {
    assetId: power.assetId,
    ratedPowerKw: power.ratedPowerKw,
    runningSeconds,
    runningHours: round(runningHours, 2),
    energyKwh: round(power.ratedPowerKw * runningHours, 2),
  };
}

export function sumEnergyKwh(energies: (RunEnergy | null)[]): number {
  return round(
    energies.reduce((sum, e) => sum + (e?.energyKwh ?? 0), 0),
    2
  );
}

function round(n: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}
