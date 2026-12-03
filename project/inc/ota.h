/* add user code begin Header */
/**
  **************************************************************************
  * @file     ota.h
  * @brief    device side OTA over BLE/USART transparent link
  **************************************************************************
  */
/* add user code end Header */

#ifndef __OTA_H
#define __OTA_H

#ifdef __cplusplus
extern "C" {
#endif

#include "at32f415.h"

/* ---------------- Flash layout ---------------- */
/* Bootloader occupies the first 16KB, application starts at 0x08004000. */
#define OTA_APP_ADDR                 (0x08004000UL)
#define OTA_FLASH_END                (0x08020000UL)   /* AT32F415KBU7-4: 128KB flash */
#define OTA_SECTOR_SIZE              (1024UL)         /* one sector / one write page is 1KB */
#define OTA_APP_SIZE                 (OTA_FLASH_END - OTA_APP_ADDR)

/* ---------------- Protocol ---------------- */
#define OTA_PACKET_SIZE              (20U)            /* 19 bytes data + 1 byte checksum */
#define OTA_PAYLOAD_SIZE             (19U)
#define OTA_TIMEOUT_MS               (3000UL)         /* packet request timeout, BLE round-trip can be slow */
#define OTA_MAX_RETRY                (5U)             /* retries per packet */
#define OTA_LINE_MAX                 (32U)            /* max length of an ASCII command */
#define OTA_RX_BUF_SIZE              (128U)           /* DMA frame buffer, larger than any valid frame */
#define OTA_LINE_END                 ""               /* host expects bare ASCII, no CRLF */

#define OTA_MAX_PACKETS              (OTA_APP_SIZE / OTA_PAYLOAD_SIZE)

/* 升级完成标志放在 Boot 区最后一个扇区（当前 Boot 约 11KB，不会用到这里） */
#define OTA_BOOT_FLAG_ADDR           (0x08003800UL)    /*0x08003800UL 0x08003C00UL*/
#define OTA_BOOT_FLAG_MAGIC          (0x4F544131UL)   /* "OTA1" */

/* ---------------- API ---------------- */
void ota_init(void);
void ota_process(void);
void ota_uart_puts(const char *str);   /* direct USART TX, no printf/semihosting */
uint8_t ota_boot_flag_get(void);       /* 1 = 上次升级成功，读后自动清除 */

/* Called from USART1_IRQHandler / SysTick_Handler, keep them short. */
void ota_uart_idle_handler(void);
void ota_systick_tick_handler(void);

#ifdef __cplusplus
}
#endif

#endif
