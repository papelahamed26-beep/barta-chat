package com.barta.chat;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

public class MainActivity extends Activity {
    private static final String PREFS_NAME = "barta_prefs";
    private static final String KEY_SERVER_URL = "server_url";

    private WebView webView;
    private SharedPreferences prefs;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        webView = new WebView(this);
        setContentView(webView);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);

        webView.addJavascriptInterface(new AndroidBridge(), "BartaAndroid");
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri target = request.getUrl();
                String scheme = target.getScheme();
                return !("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme) || "file".equalsIgnoreCase(scheme));
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame() && !"file".equalsIgnoreCase(request.getUrl().getScheme())) {
                    view.loadUrl("file:///android_asset/setup.html?error=1");
                }
            }
        });

        loadInitialPage();
    }

    private String resolveServerUrl() {
        String saved = prefs.getString(KEY_SERVER_URL, "").trim();
        if (!saved.isEmpty()) {
            return saved;
        }
        return BuildConfig.DEFAULT_SERVER_URL == null ? "" : BuildConfig.DEFAULT_SERVER_URL.trim();
    }

    private void loadInitialPage() {
        String target = resolveServerUrl();
        if (target.isEmpty()) {
            webView.loadUrl("file:///android_asset/setup.html");
        } else {
            webView.loadUrl(target);
        }
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }

    private final class AndroidBridge {
        @JavascriptInterface
        public String getSavedUrl() {
            return resolveServerUrl();
        }

        @JavascriptInterface
        public void saveServerUrl(final String url) {
            final String clean = url == null ? "" : url.trim().replaceAll("/+$", "");
            prefs.edit().putString(KEY_SERVER_URL, clean).apply();
            runOnUiThread(() -> {
                if (clean.isEmpty()) {
                    webView.loadUrl("file:///android_asset/setup.html");
                } else {
                    webView.loadUrl(clean);
                }
            });
        }

        @JavascriptInterface
        public void retryCurrentUrl() {
            runOnUiThread(MainActivity.this::loadInitialPage);
        }
    }
}
