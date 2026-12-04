use tauri::Window;

#[tauri::command]
#[allow(unused_variables)]
pub fn window_minimize(window: Window) -> Result<(), String> {
    #[cfg(desktop)]
    {
        window.minimize().map_err(|e| e.to_string())
    }
    #[cfg(not(desktop))]
    {
        Ok(())
    }
}

#[tauri::command]
#[allow(unused_variables)]
pub fn window_maximize(window: Window) -> Result<(), String> {
    #[cfg(desktop)]
    {
        if window.is_maximized().unwrap_or(false) {
            window.unmaximize().map_err(|e| e.to_string())
        } else {
            window.maximize().map_err(|e| e.to_string())
        }
    }
    #[cfg(not(desktop))]
    {
        Ok(())
    }
}

#[tauri::command]
#[allow(unused_variables)]
pub fn window_close(window: Window) -> Result<(), String> {
    #[cfg(desktop)]
    {
        window.close().map_err(|e| e.to_string())
    }
    #[cfg(not(desktop))]
    {
        Ok(())
    }
}
