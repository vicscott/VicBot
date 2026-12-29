package com.vicbot.app;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle state) {
        registerPlugin(VicBotSharePlugin.class);
        registerPlugin(VicBotInstallerPlugin.class);
        super.onCreate(state);
    }
}
