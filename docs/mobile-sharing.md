# Share into VicBot on a phone

Install a VicBot Android or iOS app built with the share receiver, and pair it with an updated
VicBot host. Pairing uses the same host address and pairing code as the rest of the app.

1. In WeChat, select the messages, merge the forward, then choose **转发到其他应用** and
   **选择手机中的应用** if your version shows those choices.
2. Choose **VicBot** in the system share menu. On iPhone you may need to enable VicBot under
   **More**. The iPhone extension saves the share and returns to the source app. Open VicBot to
   continue. Android opens VicBot directly.
3. Review the text and file list, choose a conversation, and send. **Later** keeps the item in
   the phone's share inbox. You can reopen it with **Shared with VicBot**.

The same share entry accepts text and links from other apps. It also accepts ZIP, PDF, Markdown,
plain text, CSV, and JSON files. Each share can contain up to ten files with 20 MiB combined.
Text files have a 2 MiB per-file limit. Photos and videos inside a ZIP are retained in the original
downloadable archive. VicBot indexes its file list and bounded UTF-8 excerpts. An archive without
readable text gives VicBot the file list only. WeChat determines which items its system share
menu exports, and the export contents can vary with the client and message type.

The phone stores the received share privately until you send or discard it. VicBot uploads files
after you press **Send**, and hands the message to the usual outbox, where a failed send can be
retried. The share preview has its own editor and does not replace a conversation draft.

## Building and signing

The native share receiver is installed by `scripts/configure-mobile-native.ts` when the Capacitor
projects are generated or synced. The iOS build step uses the `xcodeproj` Ruby gem.

The iOS app and `com.vicbot.app.share` extension must both be signed with the same App Group.
The generated project defaults to `group.com.vicbot.app`. When using your own registered group,
set `VICBOT_IOS_SHARE_GROUP` before generating the project, add that group to both App IDs, and
use provisioning profiles that include it. An unsigned IPA is a build artifact. A signing or
sideloading tool must preserve the matching App Group entitlement for the app and extension.
