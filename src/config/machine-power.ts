/**
 * Công suất danh định (kW) của từng loại máy.
 * Nguồn: "power consumption/Power consumption (Main Eq).xlsx". Khi file Excel thay đổi → sửa bảng này.
 *
 * Khớp theo machineType mà parser trả về (bỏ dấu cách, gạch ngang, không phân biệt hoa thường):
 *   "HSG PRO 600" → "hsgpro600", "GCSi350" → "gcsi350", "Blister CP-250" → "blistercp250"
 *
 * assetId = mã tài sản nội bộ (cột "Mã ID" trong Excel), khác với machineId trong report.
 */
interface MachinePower {
  assetId: string;
  name: string;
  ratedPowerKw: number;
}

const MACHINE_POWER: Record<string, MachinePower> = {
  hsgpro600: { assetId: '0003PR', name: 'Máy trộn cao tốc Glatt HSG Pro 600', ratedPowerKw: 45 },
  hsgpro200: { assetId: '0009PR', name: 'Máy trộn cao tốc Glatt HSG Pro 200', ratedPowerKw: 30 },
  gfbpro60: { assetId: '0005PR', name: 'Máy sấy tầng sôi Glatt GFB Pro 60', ratedPowerKw: 37 },
  gfbpro30: { assetId: '0011PR', name: 'Máy sấy tầng sôi Glatt GFB Pro 30', ratedPowerKw: 30 },
  cmi1200: { assetId: '0007PR', name: 'Máy trộn bồn Glatt CMi 1200', ratedPowerKw: 20 },
  cmi400: { assetId: '0013PR', name: 'Máy trộn bồn Glatt CMi 400', ratedPowerKw: 5 },
  gcsi350: { assetId: '0016PR', name: 'Máy bao phim Glatt GCSi 350', ratedPowerKw: 50 },
  gcsi125: { assetId: '0015PR', name: 'Máy bao phim Glatt GCSi 125', ratedPowerKw: 37 },
  fettep2020: { assetId: '0017PR', name: 'Máy dập viên Fette P2020', ratedPowerKw: 13 },
  fettep1010: { assetId: '0018PR', name: 'Máy dập viên Fette P1010', ratedPowerKw: 10 },
  blisterbmax: { assetId: '0020PR', name: 'Máy ép vỉ ACG BMAX', ratedPowerKw: 20 },
  blistercp250: { assetId: '0116PR', name: 'Máy ép vỉ tự động Tiến Tuấn CP250', ratedPowerKw: 17 },
};

export function findMachinePower(machineType: string): MachinePower | undefined {
  return MACHINE_POWER[machineType.toLowerCase().replace(/[^a-z0-9]/g, '')];
}
