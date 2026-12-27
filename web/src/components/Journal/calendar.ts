// Journal dates are civil dates in the owner's time zone. Keep month arithmetic independent of the browser's local time.
export function journalMonthRange(month: string | null) {
  if (!month || !/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month)) return undefined;
  const startDate = `${month}-01`;
  const end = new Date(startDate);
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  return { startDate, endDate: end.toISOString().slice(0, 10) };
}

export function journalMonthLabel(month: string) {
  return `${month.slice(0, 4)}年${Number(month.slice(5))}月`;
}

export function shiftJournalMonth(month: string, step: -1 | 1) {
  const first = new Date(`${month}-01`);
  first.setUTCMonth(first.getUTCMonth() + step);
  return first.toISOString().slice(0, 7);
}
