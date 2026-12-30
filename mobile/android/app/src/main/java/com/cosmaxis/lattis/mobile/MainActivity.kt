package com.cosmaxis.lattis.mobile

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import com.cosmaxis.lattis.mobile.ui.LattisApp
import com.cosmaxis.lattis.mobile.ui.theme.LattisTheme

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent {
            LattisTheme {
                LattisApp()
            }
        }
    }
}
