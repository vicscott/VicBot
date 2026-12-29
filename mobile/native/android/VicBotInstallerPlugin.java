package com.vicbot.app;

import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Pattern;

/**
 * Installs a published VicBot APK on the phone.
 *
 * The page resolves the release's APK URL and published SHA-256; this bridge downloads it, checks the
 * bytes, checks that the package is VicBot and names the expected version, then opens the Android
 * package installer. The package installer owns the confirmation and the actual replacement: this
 * plugin never installs silently.
 */
@CapacitorPlugin(name = "VicBotInstaller")
public class VicBotInstallerPlugin extends Plugin {
    private static final int MAX_BYTES = 400 * 1024 * 1024;
    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int READ_TIMEOUT_MS = 60_000;
    private static final Pattern SHA256 = Pattern.compile("^[0-9a-f]{64}$");
    private static final Pattern VERSION = Pattern.compile("^[0-9]+\\.[0-9]+\\.[0-9]+(?:-[0-9A-Za-z.-]+)?$");
    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private volatile boolean running = false;
    private volatile boolean cancelled = false;
    private volatile HttpURLConnection active = null;

    @PluginMethod
    public void install(PluginCall call) {
        final String url = call.getString("url", "");
        final String sha256 = call.getString("sha256", "").trim().toLowerCase(Locale.ROOT);
        final String version = call.getString("version", "").trim();
        final String name = call.getString("name", "VicBot.apk");
        if (!url.startsWith("https://")) {
            call.reject("VicBot only installs an update downloaded over HTTPS.");
            return;
        }
        if (!SHA256.matcher(sha256).matches()) {
            call.reject("The release did not publish a SHA-256 for this update, so it was not installed.");
            return;
        }
        if (!VERSION.matcher(version).matches()) {
            call.reject("The release did not publish a version for this update, so it was not installed.");
            return;
        }
        if (running) {
            call.reject("An update is already being installed.");
            return;
        }
        final Context context = getContext();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !context.getPackageManager().canRequestPackageInstalls()) {
            openUnknownSourcesSettings(context);
            call.reject("Allow VicBot to install unknown apps, then press Install update again.");
            return;
        }

        running = true;
        cancelled = false;
        call.setKeepAlive(true);
        executor.execute(() -> {
            File file = new File(new File(context.getCacheDir(), "updates"), safeName(name));
            try {
                download(url, file, sha256, name, version);
                verifyPackage(context, file, version);
                if (cancelled) throw new IOException("The update download was cancelled.");
                notifyListeners("installProgress", state("installing", name, version));
                openInstaller(context, file);
                JSObject done = state("staged", name, version);
                done.put("verified", "sha256");
                done.put("message", name + " is open; the Android package installer takes over.");
                notifyListeners("installProgress", done);
                call.resolve(done);
            } catch (Exception error) {
                try {
                    if (file.exists()) file.delete();
                } catch (Exception ignored) {
                    // A file that cannot be deleted is still rejected by the digest on the next attempt.
                }
                String message = error.getMessage() == null ? "The update did not install." : error.getMessage();
                JSObject failed = state(cancelled ? "cancelled" : "failed", name, version);
                failed.put("problem", message);
                notifyListeners("installProgress", failed);
                call.reject(message);
            } finally {
                running = false;
                active = null;
                call.setKeepAlive(false);
            }
        });
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        cancelled = true;
        HttpURLConnection connection = active;
        if (connection != null) connection.disconnect();
        JSObject result = new JSObject();
        result.put("cancelled", true);
        call.resolve(result);
    }

    private void download(String url, File dest, String expected, String assetName, String version) throws IOException {
        File dir = dest.getParentFile();
        if (dir != null && !dir.isDirectory() && !dir.mkdirs()) throw new IOException("Could not prepare the update folder.");
        if (dest.exists() && !dest.delete()) throw new IOException("Could not clear the earlier download.");

        HttpURLConnection http = (HttpURLConnection) new URL(url).openConnection();
        active = http;
        http.setInstanceFollowRedirects(true);
        http.setConnectTimeout(CONNECT_TIMEOUT_MS);
        http.setReadTimeout(READ_TIMEOUT_MS);
        http.setRequestProperty("User-Agent", "VicBot-Android");
        http.setRequestProperty("Accept", "application/vnd.android.package-archive");
        try {
            int code = http.getResponseCode();
            if (code < 200 || code >= 300) throw new IOException("The update download returned HTTP " + code + ".");
            long declared = Math.max(0, (long) http.getContentLength());
            if (declared > MAX_BYTES) throw new IOException("The update is larger than 400 MB.");

            MessageDigest digest;
            try {
                digest = MessageDigest.getInstance("SHA-256");
            } catch (Exception error) {
                throw new IOException("This phone cannot verify the update.", error);
            }
            long bytes = 0;
            long lastReport = 0;
            try (InputStream input = new BufferedInputStream(http.getInputStream()); FileOutputStream output = new FileOutputStream(dest)) {
                byte[] buffer = new byte[64 * 1024];
                int read;
                while ((read = input.read(buffer)) != -1) {
                    if (cancelled) throw new IOException("The update download was cancelled.");
                    bytes += read;
                    if (bytes > MAX_BYTES) throw new IOException("The update is larger than 400 MB.");
                    digest.update(buffer, 0, read);
                    output.write(buffer, 0, read);
                    if (bytes - lastReport >= 512 * 1024) {
                        lastReport = bytes;
                        JSObject progress = state("downloading", assetName, version);
                        progress.put("bytes", bytes);
                        if (declared > 0) progress.put("total", declared);
                        notifyListeners("installProgress", progress);
                    }
                }
            }
            if (bytes == 0) throw new IOException("The update download was empty.");
            if (declared > 0 && bytes != declared) throw new IOException("The update stopped at " + bytes + " of " + declared + " bytes.");
            JSObject verifying = state("verifying", assetName, version);
            verifying.put("bytes", bytes);
            if (declared > 0) verifying.put("total", declared);
            notifyListeners("installProgress", verifying);
            String actual = hex(digest.digest());
            if (!actual.equalsIgnoreCase(expected)) throw new IOException("The download does not match the published SHA-256; it was deleted.");
        } finally {
            http.disconnect();
            active = null;
        }
    }

    private void verifyPackage(Context context, File file, String version) throws IOException {
        PackageManager manager = context.getPackageManager();
        PackageInfo archive = manager.getPackageArchiveInfo(file.getAbsolutePath(), 0);
        if (archive == null) throw new IOException("The downloaded file is not an Android package.");
        if (!context.getPackageName().equals(archive.packageName)) throw new IOException("The download belongs to a different app.");
        String reported = archive.versionName == null ? "" : archive.versionName;
        if (!reported.equals(version)) throw new IOException("The downloaded app reports version " + reported + ", not " + version + ".");
    }

    private void openInstaller(Context context, File file) throws IOException {
        Uri uri;
        try {
            uri = FileProvider.getUriForFile(context, context.getPackageName() + ".vicbot.fileprovider", file);
        } catch (Exception error) {
            throw new IOException("The downloaded update could not be handed to the Android installer.", error);
        }
        Intent intent = new Intent(Intent.ACTION_VIEW);
        intent.setDataAndType(uri, "application/vnd.android.package-archive");
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            context.startActivity(intent);
        } catch (ActivityNotFoundException error) {
            throw new IOException("This phone has no Android package installer.", error);
        }
    }

    private void openUnknownSourcesSettings(Context context) {
        try {
            Intent settings = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + context.getPackageName()));
            settings.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(settings);
        } catch (Exception ignored) {
            // The rejection message still explains the switch when this Android build cannot open it.
        }
    }

    private static JSObject state(String phase, String asset, String version) {
        JSObject state = new JSObject();
        state.put("phase", phase);
        state.put("asset", asset);
        state.put("version", version);
        return state;
    }

    private static String safeName(String name) {
        String clean = name == null ? "" : name.replaceAll("[^A-Za-z0-9._-]", "_");
        if (clean.isEmpty() || clean.startsWith(".")) clean = "vicbot-" + clean;
        if (!clean.toLowerCase(Locale.ROOT).endsWith(".apk")) clean += ".apk";
        return clean.length() > 96 ? clean.substring(clean.length() - 96) : clean;
    }

    private static String hex(byte[] bytes) {
        StringBuilder out = new StringBuilder(bytes.length * 2);
        for (byte value : bytes) out.append(String.format(Locale.ROOT, "%02x", value & 0xff));
        return out.toString();
    }
}
