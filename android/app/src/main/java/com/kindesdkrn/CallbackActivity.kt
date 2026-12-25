package com.kindesdkrn

import android.app.Activity
import android.content.Intent
import android.os.Bundle

class CallbackActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val uri = intent.data
        if (intent.action == Intent.ACTION_VIEW && uri != null &&
            uri.scheme == "com.kindesdkrn" && uri.host == "kinde_callback"
        ) {
            val forward = Intent(Intent.ACTION_VIEW, uri)
            forward.setClassName(this, "net.openid.appauth.RedirectUriReceiverActivity")
            startActivity(forward)
        }
        finish()
    }
}
