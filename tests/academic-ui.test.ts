import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  normalizeAcademicAccess,
  readingCardAnswerableInChat,
  readingCardNeedsWriteDevice,
  readingCardNotice,
  readingCardNoticeFromOptions,
  readingCardOffersInstitution,
  readingCardOptionAllowed,
  readingCardOptionLabel,
  readingCardQueueLabel,
} from "../ui/academic-access";
import { getLang, setLang } from "../ui/i18n";

let language = getLang();
beforeEach(() => { language = getLang(); setLang("zh"); });
afterEach(() => setLang(language));
test("malformed and duplicate publisher rows cannot turn into a signed-in list", () => {
  const view = normalizeAcademicAccess({
    available: true,
    busy: false,
    publishers: [
      { host: " nature.com ", lastVerifiedAt: 10 },
      { host: "", lastVerifiedAt: 30 },
      { host: "science.org", lastVerifiedAt: "yesterday" },
      { host: "nature.com", lastVerifiedAt: 20 },
    ],
  });
  expect(view.publishers).toEqual([{ host: "nature.com", lastVerifiedAt: 20 }]);
  expect(() => normalizeAcademicAccess({ publishers: [] })).toThrow();
});

test("the reading card names institutional actions and keeps confirmation out of chat", () => {
  setLang("zh");
  const failed = {
    data: { readingStage: "failed" },
    options: [
      { id: "retry", label: "继续搜索" },
      { id: "institution", label: "机构访问" },
    ],
  };
  expect(readingCardOffersInstitution(failed.options)).toBe(true);
  expect(readingCardOptionLabel(failed.options[1]!)).toBe("通过机构访问");
  expect(readingCardNotice(failed)).toContain("浏览器");
  expect(readingCardNotice(failed)).toContain("不要在聊天中发送账号");

  const login = {
    data: { readingStage: "login" },
    options: [
      { id: "confirmed", label: "已完成" },
      { id: "cancel-login", label: "取消" },
    ],
  };
  expect(readingCardOptionLabel(login.options[0]!)).toBe("我已登录，继续");
  expect(readingCardOptionLabel(login.options[1]!)).toBe("取消登录");
  expect(readingCardQueueLabel(login.options)).toBe("机构登录");
  expect(readingCardNoticeFromOptions(login.options)).toContain("聊天里回复数字不会完成");
  expect(readingCardNoticeFromOptions(login.options)).toContain("微信");
  expect(readingCardNeedsWriteDevice(login.options)).toBe(true);
  expect(readingCardAnswerableInChat("confirmed")).toBe(false);
  expect(readingCardAnswerableInChat("cancel-login")).toBe(false);
  expect(readingCardOptionAllowed("confirmed", "notify")).toBe(false);
  expect(readingCardOptionAllowed("confirmed", "full")).toBe(true);
  expect(readingCardOptionAllowed("cancel-login", "notify")).toBe(false);
  expect(readingCardOptionAllowed("confirmed", "standard")).toBe(false);
});

test("the same card speaks English without changing the ids sent to the engine", () => {
  setLang("en");
  expect(readingCardOptionLabel({ id: "institution", label: "机构访问" })).toBe("Use institutional access");
  expect(readingCardOptionLabel({ id: "confirmed", label: "已完成" })).toBe("I've signed in — continue");
  expect(readingCardOptionLabel({ id: "cancel-login", label: "取消" })).toBe("Cancel sign-in");
  const hint = readingCardNoticeFromOptions([{ id: "confirmed" }, { id: "cancel-login" }]);
  expect(hint).toContain("paired web app");
  expect(hint).toContain("WeChat");
});
