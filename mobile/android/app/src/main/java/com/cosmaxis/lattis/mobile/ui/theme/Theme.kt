package com.cosmaxis.lattis.mobile.ui.theme

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

private val Purple = Color(0xFF6B4EFF)
private val PurpleDark = Color(0xFFB9A8FF)

private val LightColors = lightColorScheme(primary = Purple)
private val DarkColors = darkColorScheme(primary = PurpleDark)

@Composable
fun LattisTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = if (isSystemInDarkTheme()) DarkColors else LightColors,
        content = content,
    )
}
