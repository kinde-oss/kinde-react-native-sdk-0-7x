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
            val params = uri.queryParameterNames
            val isInvitation = !uri.getQueryParameter("invitation_code").isNullOrEmpty() &&
                "code" !in params && "error" !in params && "state" !in params
            val forward = Intent(Intent.ACTION_VIEW, uri)
            if (isInvitation) {
                forward.setClass(this, MainActivity::class.java)
            } else {
                forward.setClassName(this, "net.openid.appauth.RedirectUriReceiverActivity")
            }
            startActivity(forward)
        }
        finish()
    }
}
