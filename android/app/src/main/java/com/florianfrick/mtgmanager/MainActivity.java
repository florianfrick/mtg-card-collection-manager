package com.florianfrick.mtgmanager;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Registered before the bridge starts so Capacitor.Plugins.MtgNative is
        // available when the first page loads.
        registerPlugin(MtgNativePlugin.class);
        super.onCreate(savedInstanceState);
    }
}
