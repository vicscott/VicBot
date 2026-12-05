package com.vicbot.app;

import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.text.TextUtils;
import android.util.Base64;
import android.widget.Toast;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashSet;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Pattern;
import org.json.JSONObject;

@CapacitorPlugin(name = "VicBotShare")
public class VicBotSharePlugin extends Plugin {
    private static final int MAX_BYTES = 20 * 1024 * 1024;
    private static final int MAX_TEXT = 24_000;
    private static final int MAX_CHUNK = 192 * 1024;
    private static final int MAX_SHARES = 12;
    private static final int MAX_FILES = 10;
    private static final Pattern FILE_TYPE = Pattern.compile("(?i).*\\.(zip|pdf|md|markdown|txt|csv|json)$");
    private static final Pattern ID = Pattern.compile("[0-9a-fA-F-]{36}");
    private static final ExecutorService INTAKE = Executors.newSingleThreadExecutor();

    @Override
    protected void handleOnNewIntent(Intent intent) {
        if (intent == null || (!Intent.ACTION_SEND.equals(intent.getAction()) && !Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction()))) return;
        Intent share = new Intent(intent);
        intent.setAction(null);
        INTAKE.execute(() -> {
            try {
                store(share);
            } catch (Exception err) {
                Context context = getContext();
                String message = err instanceof IOException ? err.getMessage() : "Could not save this share in VicBot.";
                getActivity().runOnUiThread(() -> Toast.makeText(context, message, Toast.LENGTH_LONG).show());
            }
        });
    }

    private File inbox() {
        return new File(getContext().getNoBackupFilesDir(), "share-inbox");
    }

    private File[] records() {
        File[] records = inbox().listFiles(file -> ID.matcher(file.getName()).matches() && file.isDirectory());
        if (records == null) return new File[0];
        Arrays.sort(records, (left, right) -> Long.compare(left.lastModified(), right.lastModified()));
        return records;
    }

    private File record(PluginCall call) throws IOException {
        String id = call.getString("id", "");
        if (!ID.matcher(id).matches()) throw new IOException("Invalid share ID.");
        return new File(inbox(), id);
    }

    private static void deleteTree(File path) throws IOException {
        File[] files = path.listFiles();
        if (files != null) for (File file : files) deleteTree(file);
        if (path.exists() && !path.delete()) throw new IOException("Could not remove a shared file.");
    }

    @SuppressWarnings("deprecation")
    private void store(Intent intent) throws Exception {
        if (records().length >= MAX_SHARES) throw new IOException("VicBot's share inbox is full. Review existing items and share again.");
        String id = UUID.randomUUID().toString();
        File staging = new File(inbox(), "." + id);
        if (!staging.mkdirs()) throw new IOException("Could not create a VicBot share.");
        try {
            ContentResolver resolver = getContext().getContentResolver();
            LinkedHashSet<Uri> uris = new LinkedHashSet<>();
            LinkedHashSet<String> parts = new LinkedHashSet<>();
            ArrayList<String> warnings = new ArrayList<>();
            int textLimit = MAX_TEXT;
            CharSequence text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
            if (text != null && text.length() > 0) {
                String value = text.subSequence(0, Math.min(textLimit, text.length())).toString().trim();
                if (!value.isEmpty()) parts.add(value);
                textLimit -= value.length();
                if (text.length() > MAX_TEXT) warnings.add("Shared text was shortened.");
            }
            if (Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction())) {
                ArrayList<Uri> extra = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
                if (extra != null) uris.addAll(extra);
            } else {
                Uri extra = intent.getParcelableExtra(Intent.EXTRA_STREAM);
                if (extra != null) uris.add(extra);
            }
            ClipData clip = intent.getClipData();
            if (clip != null) for (int index = 0; index < Math.min(clip.getItemCount(), 30); index++) {
                ClipData.Item item = clip.getItemAt(index);
                if (item.getUri() != null) uris.add(item.getUri());
                CharSequence clipText = item.getText();
                if (clipText == null || parts.contains(clipText.toString().trim())) continue;
                if (clipText.length() > textLimit && !warnings.contains("Shared text was shortened.")) warnings.add("Shared text was shortened.");
                String value = clipText.subSequence(0, Math.min(textLimit, clipText.length())).toString().trim();
                if (!value.isEmpty() && parts.add(value)) textLimit = Math.max(0, textLimit - value.length() - 2);
            }
            JSArray files = new JSArray();
            int remainingBytes = MAX_BYTES;
            int seen = 0;
            for (Uri uri : uris) {
                if (++seen > MAX_FILES) {
                    warnings.add("Only the first 10 shared files were reviewed.");
                    break;
                }
                if (uri == null || !"content".equals(uri.getScheme())) continue;
                String name = "Shared file";
                File dest = new File(staging, "file-" + files.length());
                try {
                    name = nameOf(resolver, uri);
                    String type = resolver.getType(uri);
                    if (type == null) type = intent.getType();
                    name = withExtension(name, type);
                    if (!FILE_TYPE.matcher(name).matches()) {
                        warnings.add(name + " was skipped because its file type is unsupported.");
                        continue;
                    }
                    int limit = name.toLowerCase(Locale.ROOT).matches(".*\\.(zip|pdf)$")
                        ? remainingBytes : Math.min(remainingBytes, 2 * 1024 * 1024);
                    int size = copyFile(resolver, uri, dest, limit);
                    remainingBytes -= size;
                    JSObject file = new JSObject();
                    file.put("name", name);
                    file.put("size", size);
                    file.put("type", type == null ? "application/octet-stream" : type);
                    files.put(file);
                } catch (IOException | RuntimeException err) {
                    deleteTree(dest);
                    warnings.add(name + " could not be read or exceeded the size limit.");
                }
            }
            if (parts.isEmpty() && files.length() == 0 && warnings.isEmpty()) warnings.add("WeChat did not provide readable text or a supported file.");
            JSObject item = new JSObject();
            item.put("id", id);
            item.put("text", TextUtils.join("\n\n", parts));
            item.put("files", files);
            item.put("warnings", new JSArray(warnings));
            try (FileOutputStream metadata = new FileOutputStream(new File(staging, "record.json"))) {
                metadata.write(item.toString().getBytes(StandardCharsets.UTF_8));
            }
            if (!staging.renameTo(new File(inbox(), id))) throw new IOException("Could not save this share in VicBot.");
        } finally {
            if (staging.exists()) deleteTree(staging);
        }
    }

    private static String nameOf(ContentResolver resolver, Uri uri) {
        try (Cursor cursor = resolver.query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                String name = cursor.getString(0);
                if (name != null) {
                    name = name.replaceAll("[\\p{Cntrl}/\\\\]", " ").trim();
                    if (name.length() > 180) {
                        int dot = name.lastIndexOf('.');
                        name = dot >= name.length() - 12 && dot >= 0 ? name.substring(0, 160) + name.substring(dot) : name.substring(0, 180);
                    }
                    if (!name.isEmpty()) return name;
                }
            }
        }
        return "Shared file";
    }

    private static String withExtension(String name, String type) {
        if (FILE_TYPE.matcher(name).matches()) return name;
        if ("application/zip".equals(type) || "application/x-zip-compressed".equals(type)) return name + ".zip";
        if ("application/pdf".equals(type)) return name + ".pdf";
        if ("text/plain".equals(type)) return name + ".txt";
        if ("text/markdown".equals(type)) return name + ".md";
        if ("text/csv".equals(type)) return name + ".csv";
        if ("application/json".equals(type)) return name + ".json";
        return name;
    }

    private static int copyFile(ContentResolver resolver, Uri uri, File dest, int limit) throws IOException {
        int size = 0;
        try (InputStream input = resolver.openInputStream(uri); FileOutputStream output = new FileOutputStream(dest)) {
            if (input == null) throw new IOException("The sharing app did not provide a file.");
            byte[] buffer = new byte[65_536];
            int count;
            while ((count = input.read(buffer)) != -1) {
                if (count > limit - size) throw new IOException("File exceeds the size limit.");
                output.write(buffer, 0, count);
                size += count;
            }
        }
        if (size == 0) throw new IOException("The shared file is empty.");
        return size;
    }

    @PluginMethod
    public void list(PluginCall call) {
        try {
            JSArray items = new JSArray();
            for (File dir : records()) {
                File metadata = new File(dir, "record.json");
                if (!metadata.isFile()) continue;
                try (RandomAccessFile file = new RandomAccessFile(metadata, "r")) {
                    if (file.length() > 256 * 1024) continue;
                    byte[] bytes = new byte[(int) file.length()];
                    file.readFully(bytes);
                    items.put(new JSONObject(new String(bytes, StandardCharsets.UTF_8)));
                }
            }
            JSObject reply = new JSObject();
            reply.put("items", items);
            call.resolve(reply);
        } catch (Exception err) {
            call.reject("Could not read the VicBot share inbox.");
        }
    }

    @PluginMethod
    public void read(PluginCall call) {
        int index = call.getInt("index", -1);
        int offset = call.getInt("offset", -1);
        if (index < 0 || index >= MAX_FILES || offset < 0 || offset >= MAX_BYTES) {
            call.reject("Invalid share file request.");
            return;
        }
        try (RandomAccessFile file = new RandomAccessFile(new File(record(call), "file-" + index), "r")) {
            int count = (int) Math.min(MAX_CHUNK, Math.max(0, file.length() - offset));
            if (count == 0) throw new IOException("The shared file is incomplete.");
            byte[] bytes = new byte[count];
            file.seek(offset);
            file.readFully(bytes);
            JSObject reply = new JSObject();
            reply.put("data", Base64.encodeToString(bytes, Base64.NO_WRAP));
            call.resolve(reply);
        } catch (Exception err) {
            call.reject("Could not read the shared file.");
        }
    }

    @PluginMethod
    public void remove(PluginCall call) {
        try {
            deleteTree(record(call));
            call.resolve();
        } catch (IOException err) {
            call.reject("Could not remove the shared item.");
        }
    }
}
