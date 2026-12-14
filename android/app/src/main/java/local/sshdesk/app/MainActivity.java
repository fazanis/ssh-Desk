package local.sshdesk.app;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.util.Base64;
import android.os.Build;
import android.view.WindowInsets;
import android.widget.FrameLayout;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import com.google.android.gms.auth.api.identity.AuthorizationRequest;
import com.google.android.gms.auth.api.identity.Identity;
import com.google.android.gms.common.api.ApiException;
import com.google.android.gms.common.api.CommonStatusCodes;
import com.google.android.gms.common.api.Scope;
import com.jcraft.jsch.ChannelShell;
import com.jcraft.jsch.ChannelSftp;
import com.jcraft.jsch.HostKey;
import com.jcraft.jsch.HostKeyRepository;
import com.jcraft.jsch.JSch;
import com.jcraft.jsch.Session;
import com.jcraft.jsch.UserInfo;
import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONObject;

public final class MainActivity extends Activity {
    private static final String ORIGIN = "https://sshdesk.local/";
    private final ExecutorService workers = Executors.newCachedThreadPool();
    private final ExecutorService requests = Executors.newSingleThreadExecutor();
    private final ConcurrentHashMap<String, Connection> connections = new ConcurrentHashMap<>();
    private WebView web;
    private CompletableFuture<Uri> picker;
    private CompletableFuture<String> googleAuthorization;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        web = new WebView(this);
        web.setBackgroundColor(0xff10161d);
        FrameLayout root = new FrameLayout(this);
        root.addView(web, new FrameLayout.LayoutParams(-1, -1));
        if (Build.VERSION.SDK_INT >= 35) {
            root.setOnApplyWindowInsetsListener((view, insets) -> {
                var bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                return insets;
            });
        }
        setContentView(root);
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setDomStorageEnabled(true);
        web.getSettings().setAllowFileAccess(false);
        web.getSettings().setAllowContentAccess(false);
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return true;
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                String url = request.getUrl().toString();
                if ("https".equals(request.getUrl().getScheme()) &&
                    ("www.googleapis.com".equals(request.getUrl().getHost()) || "api.github.com".equals(request.getUrl().getHost()))) {
                    return null;
                }
                if (url.startsWith(ORIGIN)) {
                    String name = url.substring(ORIGIN.length());
                    String mime = switch (name) {
                        case "index.html" -> "text/html";
                        case "style.css", "renderer.css" -> "text/css";
                        case "renderer.js" -> "application/javascript";
                        default -> null;
                    };
                    try {
                        if (mime != null) return new WebResourceResponse(mime, "UTF-8", getAssets().open(name));
                    } catch (Exception ignored) {}
                }
                return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found",
                    java.util.Map.of(), new ByteArrayInputStream(new byte[0]));
            }
        });
        web.addJavascriptInterface(new Bridge(), "androidSshDesk");
        web.loadUrl(ORIGIN + "index.html");
    }

    @Override protected void onDestroy() {
        connections.values().forEach(Connection::close);
        requests.shutdownNow();
        workers.shutdownNow();
        web.destroy();
        super.onDestroy();
    }

    private void js(String code) {
        runOnUiThread(() -> { if (!isDestroyed()) web.evaluateJavascript(code, null); });
    }

    private void event(String id, String kind, String field, String value) {
        js("window.androidSshDeskEvent?.({id:" + JSONObject.quote(id) + ",kind:" +
            JSONObject.quote(kind) + "," + field + ":" + JSONObject.quote(value) + "})");
    }

    private class Bridge {
        @JavascriptInterface public void invoke(int request, String method, String arguments) {
            if (arguments.length() > 2_000_000) return;
            ExecutorService executor = switch (method) {
                case "profiles", "server-folders", "add-server-folder", "move-profile", "save", "remove", "input", "resize", "close" -> requests;
                default -> workers;
            };
            executor.execute(() -> {
                try {
                    Object value = dispatch(method, new JSONArray(arguments));
                    js("window.androidSshDeskReply?.(" + request + ",null," + new JSONArray().put(value) + "[0])");
                } catch (Exception error) {
                    String message = error.getMessage();
                    js("window.androidSshDeskReply?.(" + request + "," +
                        JSONObject.quote(message == null ? "Операция прервана" : message) + ",null)");
                }
            });
        }
    }

    private Object dispatch(String method, JSONArray args) throws Exception {
        return switch (method) {
            case "profiles" -> {
                JSONArray result = new JSONArray();
                for (JSONObject profile : profiles().values()) result.put(publicProfile(profile));
                yield result;
            }
            case "server-folders" -> new JSONArray(getPreferences(MODE_PRIVATE).getString("serverFolders", "[]"));
            case "add-server-folder" -> {
                String path = groupPath(args.getString(0));
                if (path.isEmpty()) throw new IllegalArgumentException("Введите имя папки");
                JSONArray folders = new JSONArray(getPreferences(MODE_PRIVATE).getString("serverFolders", "[]"));
                boolean exists = false;
                for (int index = 0; index < folders.length(); index++) {
                    if (path.equals(folders.getString(index))) exists = true;
                }
                if (!exists && !getPreferences(MODE_PRIVATE).edit().putString("serverFolders", folders.put(path).toString()).commit()) {
                    throw new java.io.IOException("Не удалось сохранить папку");
                }
                yield JSONObject.NULL;
            }
            case "move-profile" -> {
                var stored = profiles();
                JSONObject profile = stored.get(args.getString(0));
                if (profile == null) throw new IllegalStateException("Профиль не найден");
                profile.put("group", groupPath(args.getString(1)));
                writeProfiles(new JSONObject(stored));
                yield JSONObject.NULL;
            }
            case "app-version" -> getPackageManager().getPackageInfo(getPackageName(), 0).versionName;
            case "open-release" -> {
                runOnUiThread(() -> startActivity(new Intent(Intent.ACTION_VIEW,
                    Uri.parse("https://github.com/fazanis/ssh-Desk/releases/latest"))));
                yield JSONObject.NULL;
            }
            case "save" -> save(args.getJSONObject(0), args.getString(1), args.getBoolean(2));
            case "remove" -> {
                JSONObject profiles = new JSONObject(profiles());
                profiles.remove(args.getString(0));
                writeProfiles(profiles);
                yield JSONObject.NULL;
            }
            case "key" -> {
                Uri uri = choose(null);
                if (uri != null) {
                    getContentResolver().takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
                }
                yield uri == null ? JSONObject.NULL : uri.toString();
            }
            case "drive-token" -> {
                String token = driveToken(args.optBoolean(0));
                yield token == null ? JSONObject.NULL : token;
            }
            case "connect" -> {
                connect(args.getString(0), args.getString(1), args.getString(2));
                yield JSONObject.NULL;
            }
            case "close" -> {
                Connection connection = connections.remove(args.getString(0));
                if (connection != null) connection.close();
                yield JSONObject.NULL;
            }
            case "input" -> {
                Connection connection = connection(args.getString(0));
                if (connection.input != null) {
                    connection.input.write(args.getString(1).getBytes(StandardCharsets.UTF_8));
                    connection.input.flush();
                }
                yield JSONObject.NULL;
            }
            case "resize" -> {
                ChannelShell shell = connection(args.getString(0)).shell;
                if (shell != null) shell.setPtySize(args.getInt(1), args.getInt(2), 0, 0);
                yield JSONObject.NULL;
            }
            case "list", "upload", "download", "mkdir", "rename" -> files(method, args);
            default -> throw new IllegalArgumentException("Неизвестная операция");
        };
    }

    private java.util.Map<String, JSONObject> profiles() throws Exception {
        JSONObject data = new JSONObject(getPreferences(MODE_PRIVATE).getString("profiles", "{}"));
        java.util.Map<String, JSONObject> result = new java.util.LinkedHashMap<>();
        var ids = data.keys();
        while (ids.hasNext()) {
            String id = ids.next();
            result.put(id, data.getJSONObject(id));
        }
        return result;
    }

    private void writeProfiles(JSONObject data) throws Exception {
        if (!getPreferences(MODE_PRIVATE).edit().putString("profiles", data.toString()).commit()) {
            throw new java.io.IOException("Не удалось сохранить профили");
        }
    }

    private JSONObject publicProfile(JSONObject profile) throws Exception {
        JSONObject result = new JSONObject(profile.toString());
        result.put("hasSecret", result.remove("encrypted") != null);
        result.put("auth", result.optString("auth", result.optString("key").isEmpty() ? "password" : "key"));
        return result;
    }

    private JSONObject save(JSONObject input, String secret, boolean remember) throws Exception {
        String id = input.optString("id");
        if (id.isEmpty()) id = UUID.randomUUID().toString();
        String host = input.getString("host").trim();
        String user = input.getString("user").trim();
        int port = input.getInt("port");
        if (host.isEmpty() || user.isEmpty() || port < 1 || port > 65535) throw new IllegalArgumentException("Проверьте сервер, порт и пользователя");
        String name = input.optString("name").trim();
        String folder = input.optString("folder");
        String group = groupPath(input.optString("group"));
        JSONObject profile = new JSONObject().put("id", id).put("name", name.isEmpty() ? user + "@" + host : name)
            .put("host", host).put("port", port).put("user", user).put("folder", folder.isEmpty() ? "." : folder)
            .put("key", input.optString("key")).put("group", group)
            .put("auth", input.optString("auth", input.optString("key").isEmpty() ? "password" : "key"));
        var stored = profiles();
        JSONObject old = stored.get(id);
        if (remember && !secret.isEmpty()) {
            profile.put("encrypted", LocalSecrets.encrypt(secret, id));
        } else if (remember && old != null && old.has("encrypted") && host.equals(old.optString("host"))
                && port == old.optInt("port") && user.equals(old.optString("user"))
                && profile.optString("key").equals(old.optString("key"))) {
            profile.put("encrypted", old.getString("encrypted"));
        }
        JSONObject data = new JSONObject(stored);
        data.put(id, profile);
        writeProfiles(data);
        return publicProfile(profile);
    }

    private String groupPath(String value) {
        var parts = Arrays.stream(value.split("/")).map(String::trim).filter(part -> !part.isEmpty())
            .collect(java.util.stream.Collectors.toList());
        if (parts.size() > 12 || parts.contains(".") || parts.contains("..")) {
            throw new IllegalArgumentException("Укажите до 12 уровней папок без «.» и «..»");
        }
        String path = String.join("/", parts);
        if (path.length() > 240) throw new IllegalArgumentException("Путь папки слишком длинный");
        return path;
    }

    private Connection connection(String id) {
        Connection connection = connections.get(id);
        if (connection == null) throw new IllegalStateException("Соединение закрыто");
        return connection;
    }

    private void connect(String profileId, String id, String secret) throws Exception {
        JSONObject profile = profiles().get(profileId);
        if (profile == null) throw new IllegalArgumentException("Профиль не найден");
        if (secret.isEmpty() && profile.has("encrypted")) {
            try {
                secret = LocalSecrets.decrypt(profile.getString("encrypted"), profileId);
            } catch (Exception error) {
                throw new IllegalStateException("Не удалось прочитать сохранённый пароль. Введите его повторно.");
            }
        }
        JSch jsch = new JSch();
        String key = profile.optString("key");
        if (key.isEmpty() && profile.optString("auth").equals("key")) {
            throw new IllegalStateException("Выберите приватный ключ на этом устройстве");
        }
        if (!key.isEmpty()) {
            try (InputStream source = getContentResolver().openInputStream(Uri.parse(key))) {
                byte[] privateKey = source.readNBytes(1024 * 1024 + 1);
                try {
                    if (privateKey.length > 1024 * 1024) throw new IllegalArgumentException("Файл ключа слишком большой");
                    jsch.addIdentity("profile", privateKey, null, secret.getBytes(StandardCharsets.UTF_8));
                } finally {
                    Arrays.fill(privateKey, (byte) 0);
                }
            }
        }
        String host = profile.getString("host");
        int port = profile.getInt("port");
        Session session = jsch.getSession(profile.getString("user"), host, port);
        if (key.isEmpty()) session.setPassword(secret);
        session.setConfig("StrictHostKeyChecking", "yes");
        session.setConfig("PreferredAuthentications", key.isEmpty() ? "password" : "publickey");
        session.setHostKeyRepository(new HostTrust(host, port));
        session.setServerAliveInterval(20000);
        Connection connection = new Connection(session);
        if (connections.putIfAbsent(id, connection) != null) throw new IllegalArgumentException("Вкладка уже подключена");
        try {
            session.connect(90000);
            if (connections.get(id) != connection) throw new IllegalStateException("Подключение отменено");
            ChannelShell shell = (ChannelShell) session.openChannel("shell");
            connection.shell = shell;
            shell.setPtyType("xterm-256color");
            InputStream output = shell.getInputStream();
            connection.input = shell.getOutputStream();
            shell.connect(10000);
            workers.execute(() -> {
                try (output) {
                    byte[] data = new byte[8192];
                    for (int count; (count = output.read(data)) != -1;) {
                        event(id, "data", "base64", Base64.encodeToString(data, 0, count, Base64.NO_WRAP));
                    }
                } catch (Exception ignored) {
                } finally {
                    if (connections.remove(id, connection)) {
                        connection.close();
                        event(id, "closed", "message", "Соединение закрыто");
                    }
                }
            });
        } catch (Exception error) {
            connections.remove(id, connection);
            connection.close();
            throw error;
        }
    }

    private final class HostTrust implements HostKeyRepository {
        private final String endpoint;
        private final String label;
        HostTrust(String host, int port) {
            label = host + ":" + port;
            endpoint = "host:" + host.toLowerCase(java.util.Locale.ROOT) + ":" + port;
        }
        @Override public int check(String host, byte[] key) {
            try {
                String fingerprint = "SHA256:" + Base64.encodeToString(MessageDigest.getInstance("SHA-256").digest(key), Base64.NO_WRAP | Base64.NO_PADDING);
                String known = getPreferences(MODE_PRIVATE).getString(endpoint, null);
                if (known == null) {
                    if (!confirm(label, fingerprint + "\nСверьте отпечаток с отпечатком сервера.")) return NOT_INCLUDED;
                    synchronized (MainActivity.this) {
                        known = getPreferences(MODE_PRIVATE).getString(endpoint, null);
                        if (known == null && getPreferences(MODE_PRIVATE).edit().putString(endpoint, fingerprint).commit()) return OK;
                    }
                }
                return fingerprint.equals(known) ? OK : CHANGED;
            } catch (Exception error) {
                return NOT_INCLUDED;
            }
        }
        @Override public void add(HostKey key, UserInfo info) {}
        @Override public void remove(String host, String type) {}
        @Override public void remove(String host, String type, byte[] key) {}
        @Override public String getKnownHostsRepositoryID() { return "SSH Desk"; }
        @Override public HostKey[] getHostKey() { return new HostKey[0]; }
        @Override public HostKey[] getHostKey(String host, String type) { return new HostKey[0]; }
    }

    private boolean confirm(String title, String detail) throws Exception {
        CompletableFuture<Boolean> answer = new CompletableFuture<>();
        runOnUiThread(() -> new AlertDialog.Builder(this).setTitle(title).setMessage(detail)
            .setPositiveButton("Доверять", (dialog, button) -> answer.complete(true))
            .setNegativeButton("Отмена", (dialog, button) -> answer.complete(false))
            .setOnDismissListener(dialog -> answer.complete(false)).show());
        return answer.get(80, TimeUnit.SECONDS);
    }

    private Uri choose(String name) throws Exception {
        CompletableFuture<Uri> answer = new CompletableFuture<>();
        runOnUiThread(() -> {
            if (picker != null) {
                answer.completeExceptionally(new IllegalStateException("Выбор файла уже открыт"));
                return;
            }
            Intent intent = new Intent(name == null ? Intent.ACTION_OPEN_DOCUMENT : Intent.ACTION_CREATE_DOCUMENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType(name == null ? "*/*" : "application/octet-stream");
            if (name != null) intent.putExtra(Intent.EXTRA_TITLE, name);
            picker = answer;
            try {
                startActivityForResult(intent, 1);
            } catch (Exception error) {
                picker = null;
                answer.completeExceptionally(error);
            }
        });
        return answer.get();
    }

    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == 2 && googleAuthorization != null) {
            try {
                String token = result == RESULT_OK && data != null
                    ? Identity.getAuthorizationClient(this).getAuthorizationResultFromIntent(data).getAccessToken() : null;
                finishGoogleAuthorization(token, null);
            } catch (Exception error) {
                finishGoogleAuthorization(null, error);
            }
            return;
        }
        if (request != 1 || picker == null) return;
        CompletableFuture<Uri> answer = picker;
        picker = null;
        answer.complete(result == RESULT_OK && data != null ? data.getData() : null);
    }

    private String driveToken(boolean interactive) throws Exception {
        if (!interactive && !getPreferences(MODE_PRIVATE).getBoolean("driveEnabled", false)) return null;
        CompletableFuture<String> answer = new CompletableFuture<>();
        runOnUiThread(() -> {
            if (googleAuthorization != null) {
                answer.completeExceptionally(new IllegalStateException("Вход в Google уже открыт"));
                return;
            }
            googleAuthorization = answer;
            var request = AuthorizationRequest.builder().setRequestedScopes(java.util.List.of(
                new Scope("https://www.googleapis.com/auth/drive.appdata"))).build();
            Identity.getAuthorizationClient(this).authorize(request)
                .addOnSuccessListener(this, result -> {
                    try {
                        if (result.hasResolution()) {
                            if (!interactive) {
                                finishGoogleAuthorization(null, null);
                                return;
                            }
                            startIntentSenderForResult(result.getPendingIntent().getIntentSender(), 2, null, 0, 0, 0);
                        } else {
                            finishGoogleAuthorization(result.getAccessToken(), null);
                        }
                    } catch (Exception error) {
                        finishGoogleAuthorization(null, error);
                    }
                })
                .addOnFailureListener(this, error -> {
                    if (error instanceof ApiException api && api.getStatusCode() == CommonStatusCodes.DEVELOPER_ERROR) {
                        finishGoogleAuthorization(null, new IllegalStateException("В этой сборке Android ещё не настроен вход через Google."));
                    } else {
                        finishGoogleAuthorization(null, error);
                    }
                });
        });
        return answer.get(180, TimeUnit.SECONDS);
    }

    private void finishGoogleAuthorization(String token, Exception error) {
        var answer = googleAuthorization;
        googleAuthorization = null;
        if (answer == null) return;
        if (token != null) getPreferences(MODE_PRIVATE).edit().putBoolean("driveEnabled", true).apply();
        if (error == null) answer.complete(token);
        else answer.completeExceptionally(error);
    }

    private Object files(String method, JSONArray args) throws Exception {
        Connection connection = connection(args.getString(0));
        String path = args.getString(1);
        synchronized (connection) {
            ChannelSftp sftp = connection.sftp();
            switch (method) {
                case "list":
                    String folder = sftp.realpath(path);
                    JSONArray files = new JSONArray();
                    for (ChannelSftp.LsEntry file : sftp.ls(literalPath(folder))) {
                        String name = file.getFilename();
                        if (name.equals(".") || name.equals("..")) continue;
                        files.put(new JSONObject().put("name", name).put("directory", file.getAttrs().isDir())
                            .put("size", file.getAttrs().getSize()));
                    }
                    return new JSONObject().put("folder", folder).put("files", files);
                case "mkdir":
                    sftp.mkdir(path);
                    break;
                case "rename":
                    sftp.rename(literalPath(path), literalPath(args.getString(2)));
                    break;
                case "upload":
                    Uri source = choose(null);
                    if (source == null) break;
                    String name;
                    try (var cursor = getContentResolver().query(source, new String[]{android.provider.OpenableColumns.DISPLAY_NAME}, null, null, null)) {
                        if (cursor == null || !cursor.moveToFirst()) throw new IllegalArgumentException("Не удалось определить имя файла");
                        name = cursor.getString(0);
                    }
                    if (name == null || name.isEmpty() || name.contains("/") || name.equals(".") || name.equals("..")) {
                        throw new IllegalArgumentException("Недопустимое имя файла");
                    }
                    String prefix = path.endsWith("/") ? path : path + "/";
                    String target = prefix + name;
                    try {
                        sftp.lstat(literalPath(target));
                        throw new IllegalStateException("Файл уже существует");
                    } catch (com.jcraft.jsch.SftpException error) {
                        if (error.id != ChannelSftp.SSH_FX_NO_SUCH_FILE) throw error;
                    }
                    String temporary = prefix + ".sshdesk-" + UUID.randomUUID() + ".part";
                    try (InputStream input = getContentResolver().openInputStream(source)) {
                        sftp.put(input, temporary);
                        sftp.rename(temporary, literalPath(target));
                    } finally {
                        try { sftp.rm(temporary); } catch (com.jcraft.jsch.SftpException ignored) {}
                    }
                    break;
                case "download":
                    Uri destination = choose(path.substring(path.lastIndexOf('/') + 1));
                    if (destination == null) break;
                    try (OutputStream output = getContentResolver().openOutputStream(destination, "w")) {
                        if (output == null) throw new java.io.IOException("Не удалось открыть выбранный файл");
                        sftp.get(literalPath(path), output);
                    } catch (Exception error) {
                        try { android.provider.DocumentsContract.deleteDocument(getContentResolver(), destination); }
                        catch (Exception ignored) {}
                        throw error;
                    }
                    break;
                default:
                    throw new IllegalArgumentException("Неизвестная файловая операция");
            }
            return JSONObject.NULL;
        }
    }

    private static String literalPath(String path) {
        return path.replace("\\", "\\\\").replace("*", "\\*").replace("?", "\\?");
    }

    private static final class Connection {
        final Session session;
        volatile ChannelShell shell;
        volatile OutputStream input;
        private ChannelSftp files;
        Connection(Session session) { this.session = session; }
        ChannelSftp sftp() throws Exception {
            if (files == null || !files.isConnected()) {
                files = (ChannelSftp) session.openChannel("sftp");
                files.connect(10000);
            }
            return files;
        }
        void close() {
            session.disconnect();
        }
    }
}
