import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HOME } from "./config";
import { relayConfig, startReverseTunnel } from "./daemon/relay";
import type { WechatPluginView } from "./types";
import { startWechat } from "./wechat";
import { wechatConfigured } from "./wechat-config";
import { startWecomKf } from "./wecom-kf";
import { wecomKfConfig, wecomKfConfigured } from "./wecom-kf-config";
import { startWeixinBot } from "./weixin-bot";
import { weixinBotConfigured } from "./weixin-bot-config";

const removed = join(HOME, "wechat-plugin.uninstalled");

export function wechatPluginInstalled(): boolean {
  return !existsSync(removed);
}

export function wechatPluginView(): WechatPluginView {
  return {
    installed: wechatPluginInstalled(),
    officialAccount: wechatConfigured(),
    customerService: wecomKfConfigured(),
    personalWeChat: weixinBotConfigured(),
  };
}

export function wechatPluginRuntime(relay: ReturnType<typeof relayConfig>) {
  let officialAccount: ReturnType<typeof startWechat> = null;
  let customerService: ReturnType<typeof startWecomKf> = null;
  let personalWeChat: ReturnType<typeof startWeixinBot> = null;
  let tunnel: ReturnType<typeof startReverseTunnel> | null = null;

  function stop(): void {
    tunnel?.stop();
    officialAccount?.stop();
    customerService?.stop();
    personalWeChat?.stop();
    tunnel = officialAccount = customerService = personalWeChat = null;
  }

  function start(): void {
    if (!wechatPluginInstalled()) return;
    officialAccount = startWechat();
    customerService = startWecomKf();
    const settings = wecomKfConfig();
    if (customerService && settings?.relayPort) {
      if (relay && settings.relayPort !== relay.port) {
        tunnel = startReverseTunnel(relay.target, settings.relayPort, settings.callbackHost, settings.callbackPort, "wecom-kf");
      } else {
        console.warn("WeCom KF: the callback tunnel needs VICBOT_RELAY_SSH and a dedicated remote port.");
      }
    }
    personalWeChat = startWeixinBot();
  }

  function setInstalled(installed: boolean): void {
    if (installed === wechatPluginInstalled()) return;
    if (!installed) {
      writeFileSync(removed, "", { mode: 0o600 });
      stop();
      return;
    }
    rmSync(removed, { force: true });
    try {
      start();
    } catch (error) {
      stop();
      writeFileSync(removed, "", { mode: 0o600 });
      throw error;
    }
  }

  return { start, stop, setInstalled };
}
