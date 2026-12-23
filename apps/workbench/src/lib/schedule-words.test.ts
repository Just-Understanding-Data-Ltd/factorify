import { describe, expect, it } from "vitest";
import { computeUpcomingFireIsos } from "@factorify/application/control-plane/schemas";
import { inOrdinal, timingInWords, zoneInWords } from "./schedule-words";

describe("when a schedule runs, in words", () => {
  it.each([
    // Several times an hour, and every hour.
    ["* * * * *", "Every minute"],
    ["*/15 * * * *", "Every 15 minutes"],
    ["0,15,30,45 * * * *", "Every 15 minutes"],
    ["5,35 * * * *", "Every hour at 5 and 35 minutes past"],
    ["0 * * * *", "Every hour"],
    ["0 0-23 * * *", "Every hour"],
    ["15 * * * *", "Every hour at 15 minutes past"],
    ["1 * * * *", "Every hour at 1 minute past"],
    ["0 */2 * * *", "Every 2 hours"],
    ["30 */2 * * *", "Every 2 hours at 30 minutes past"],
    ["0 1-23/2 * * *", "Every 2 hours from 01:00, London time"],
    ["0 9-17 * * *", "Every hour from 09:00 to 17:00, London time"],
    ["30 9-17 * * 1-5", "Every hour from 09:30 to 17:30 on weekdays, London time"],
    ["*/15 9-17 * * 1-5", "Every 15 minutes from 09:00 to 17:45 on weekdays, London time"],
    ["*/10 9 * * *", "Every 10 minutes from 09:00 to 09:50, London time"],
    ["* 9 * * *", "Every minute from 09:00 to 09:59, London time"],
    ["0 * * * 1", "Every hour on Mondays, London time"],
    ["*/15 * * * 6,0", "Every 15 minutes on Saturdays and Sundays, London time"],
    ["0 * * * 1-6", "Every hour except on Sundays, London time"],
    ["0 * 1 * *", "Every hour on the 1st of every month, London time"],
    ["0 * 1 * 1", "Every hour on the 1st of every month and on Mondays, London time"],
    ["0 * * 12 *", "Every hour in December, London time"],
    // At times of the day.
    ["0 7 * * *", "Every day at 07:00, London time"],
    ["0 7 * * 0-6", "Every day at 07:00, London time"],
    ["0 7 * * 1-7", "Every day at 07:00, London time"],
    ["0 7 1-31 * *", "Every day at 07:00, London time"],
    ["  0   7 * * *  ", "Every day at 07:00, London time"],
    ["0 0 7 * * *", "Every day at 07:00, London time"],
    ["0 7,19 * * *", "Every day at 07:00 and 19:00, London time"],
    ["0 */6 * * *", "Every day at 00:00, 06:00, 12:00 and 18:00, London time"],
    ["0,30 7 * * *", "Every day at 07:00 and 07:30, London time"],
    ["0 7 * * 1-5", "Every weekday at 07:00, London time"],
    ["0 7 * * MON-FRI", "Every weekday at 07:00, London time"],
    ["0 7 * * 5,4,3,2,1", "Every weekday at 07:00, London time"],
    ["0 9 * * 1", "Every Monday at 09:00, London time"],
    ["0 9 * * 7", "Every Sunday at 09:00, London time"],
    ["0 9 * * 0,6", "Every Saturday and Sunday at 09:00, London time"],
    ["0 9 * * 1,3,5", "Every Monday, Wednesday and Friday at 09:00, London time"],
    ["0 9 * * 0,1,2,3,4,5", "Every day except Saturday at 09:00, London time"],
    ["0 7 * 1,7 *", "Every day in January and July at 07:00, London time"],
    ["0 7 * JUN-AUG MON-FRI", "Every weekday in June, July and August at 07:00, London time"],
    ["0 7 1 * *", "On the 1st of every month at 07:00, London time"],
    ["0 7 1,15 * *", "On the 1st and 15th of every month at 07:00, London time"],
    ["0 7 1-7 * *", "From the 1st to the 7th of every month at 07:00, London time"],
    ["0 7 31 * *", "On the 31st of the months that have one at 07:00, London time"],
    ["0 7 29 * *", "On the 29th of the months that have one at 07:00, London time"],
    ["0 7 1 1 *", "Every year on 1 January at 07:00, London time"],
    ["0 7 1 */3 *", "On the 1st of January, April, July and October at 07:00, London time"],
    // Cron takes a day that is either of the two.
    ["0 7 1 * 1", "On the 1st of every month and every Monday at 07:00, London time"],
    ["0 7 1-7 * 1", "From the 1st to the 7th of every month and every Monday at 07:00, London time"],
    ["0 7 15 * 1-5", "On the 15th of every month and every weekday at 07:00, London time"],
    ["0 7 1-31 * 1", "Every day at 07:00, London time"],
  ])("%s is %s", (cronExpr, words) => {
    expect(timingInWords(cronExpr, "Europe/London")).toBe(words);
  });

  it.each(["*/7 * * * *", "0 7 */2 * *", "0 7 */2 * 1", "0 1,2,5,9,11 * * *", "30 0 7 * * *", "*/10 * * * * *", "0 7 1 1 1", "5,20,30 9-17 * * *", "0 7 1,5,9,20,28 * *", "0 7 29 2 *", "now and then", "61 * * * *", "0 0 30 2 *", ""])(
    "says nothing of %j, which has no short sentence or cannot be read",
    (cronExpr) => {
      expect(timingInWords(cronExpr, "Europe/London")).toBeUndefined();
    },
  );

  it("names no zone when it is given none", () => {
    expect(["0 7 * * 1-5", "*/15 9-17 * * 1-5", "0 * * * *", "61 * * * *"].map((cronExpr) => timingInWords(cronExpr))).toEqual([
      "Every weekday at 07:00", "Every 15 minutes from 09:00 to 17:45 on weekdays", "Every hour", undefined,
    ]);
  });

  it("says nothing in a zone that nobody knows", () => {
    expect(timingInWords("0 7 * * *", "Mars/Olympus")).toBeUndefined();
  });

  // The sentence about the two together would be wrong if the control plane took a day that is both.
  it("means what the control plane does when a day of the month stands beside a day of the week", () => {
    const from = new Date("2026-12-24T12:00:00Z");
    const days = (cronExpr: string) => computeUpcomingFireIsos(cronExpr, "UTC", 5, from).map((iso) => iso.slice(0, 10));
    // 1 January is a Friday, and the 28th, 4th and 11th are Mondays.
    expect(days("0 7 1 * 1")).toEqual(["2026-12-28", "2027-01-01", "2027-01-04", "2027-01-11", "2027-01-18"]);
    expect(days("0 7 */2 * 1")).toEqual(["2027-01-11", "2027-01-25", "2027-02-01", "2027-02-15", "2027-03-01"]);
  });
});

describe("a zone in words", () => {
  it("is named by its city", () => {
    expect(["Europe/London", "America/New_York", "America/Argentina/Buenos_Aires", "UTC", "utc", "Etc/UTC", "Etc/GMT+5", "+05:30", "EST"].map(zoneInWords)).toEqual([
      "London time", "New York time", "Buenos Aires time", "UTC", "UTC", "UTC", "GMT+5", "UTC+05:30", "EST",
    ]);
  });

  it("is written as it is when nobody knows it", () => {
    expect(["Mars/Olympus_Mons", "London", ""].map(zoneInWords)).toEqual(["Mars/Olympus_Mons", "London", ""]);
  });
});

describe("a day of the month in words", () => {
  it("ends as it is spoken", () => {
    expect([1, 2, 3, 4, 11, 12, 13, 20, 21, 22, 23, 30, 31].map(inOrdinal)).toEqual([
      "1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "20th", "21st", "22nd", "23rd", "30th", "31st",
    ]);
  });
});
