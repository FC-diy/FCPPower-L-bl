/* add user code begin Header */
/**
  **************************************************************************
  * @file     ota.c
  * @brief    OTA receiver state machine, 1KB page buffering and flash programming
  **************************************************************************
  */
/* add user code end Header */

/* Includes ------------------------------------------------------------------*/
#include "ota.h"
#include "wk_usart.h"
#include "wk_dma.h"
#include "wk_system.h"
#include "at32f415_flash.h"

#include <stdio.h>
#include <string.h>

/* implemented in main.c */
extern void bootloader_jump_to_app(void);

/* private typedef -----------------------------------------------------------*/
typedef enum
{
  OTA_STATE_IDLE = 0,
  OTA_STATE_START,
  OTA_STATE_REQUEST,
  OTA_STATE_WAIT_PACKET,
  OTA_STATE_PROCESS,      /* 收到一帧后立刻锁定，同一请求周期不再接收第二帧 */
  OTA_STATE_FINISH,
  OTA_STATE_DONE,
  OTA_STATE_FAIL
} ota_state_type;

/* private variables ---------------------------------------------------------*/
static volatile ota_state_type ota_state = OTA_STATE_IDLE;

/* UART receive: DMA fills this buffer; USART IDLE marks the end of one frame */
static uint8_t      ota_rx_buf[OTA_RX_BUF_SIZE];
static uint8_t      ota_packet[OTA_PACKET_SIZE];
static uint8_t      ota_prev_packet[OTA_PACKET_SIZE];   /* 上一包内容，用于识别迟到的重复帧 */
static uint8_t      ota_prev_valid = 0U;
static volatile uint8_t  ota_packet_ready = 0;

/* transfer context */
static uint32_t ota_total_packets = 0;
static uint32_t ota_current_packet = 0;
static uint32_t ota_retry_cnt = 0;
static uint32_t ota_flash_addr = OTA_APP_ADDR;

/* 1KB page buffer + one packet of headroom, declared as words for 4-byte alignment */
static uint32_t ota_page_words[(OTA_SECTOR_SIZE + OTA_PAYLOAD_SIZE + 3U) / 4U];
#define ota_page_buf  ((uint8_t *)ota_page_words)
static uint32_t ota_page_len = 0;

/* time base: count SysTick reloads (SysTick->LOAD = 0xFFFFFF, AHB/8 clock) */
static volatile uint32_t ota_systick_overflow = 0;
static uint32_t ota_request_tick = 0;

static volatile uint8_t ota_upgrade_ok = 0;

/* private functions ---------------------------------------------------------*/
static void ota_uart_putc(uint8_t ch)
{
  while (usart_flag_get(USART1, USART_TDBE_FLAG) == RESET)
  {
  }
  usart_data_transmit(USART1, (uint16_t)ch);
}

/* retarget printf to USART1 so the existing ble_init() actually sends AT commands */
//int fputc(int ch, FILE *f)
//{
//  (void)f;
//  ota_uart_putc((uint8_t)ch);
//  return ch;
//}

static void ota_send_str(const char *str)
{
  while (*str != '\0')
  {
    ota_uart_putc((uint8_t)*str++);
  }
}

/* Used by ble_init() in main.c: real UART output, never touches semihosting. */
void ota_uart_puts(const char *str)
{
  ota_send_str(str);
}

static void ota_send_uint(uint32_t value)
{
  char buf[10];
  uint8_t len = 0;

  if (value == 0)
  {
    buf[len++] = '0';
  }
  while (value != 0)
  {
    buf[len++] = (char)('0' + (value % 10U));
    value /= 10U;
  }
  while (len != 0)
  {
    ota_uart_putc((uint8_t)buf[--len]);
  }
}

static void ota_send_request(uint32_t packet)
{
  ota_send_str("AT+OTA=");
  ota_send_uint(packet);
  ota_send_str(OTA_LINE_END);
}

static void ota_send_fail(uint32_t packet)
{
  ota_send_str("AT+OTA=FAIL:");
  ota_send_uint(packet);
  ota_send_str(OTA_LINE_END);
}

/* Only "AT+OTA=<decimal>" is accepted; every other frame (telemetry, etc.) is ignored. */
static uint8_t ota_parse_start_cmd(const uint8_t *buf, uint32_t len, uint32_t *value)
{
  static const uint8_t prefix[] = "AT+OTA=";
  uint32_t result = 0;
  uint32_t i = 0;
  uint8_t digits = 0;

  if (len < (sizeof(prefix) - 1U))
  {
    return 0;
  }
  for (i = 0; i < (sizeof(prefix) - 1U); i++)
  {
    if (buf[i] != prefix[i])
    {
      return 0;
    }
  }
  i = sizeof(prefix) - 1U;

  while ((i < len) && (buf[i] >= '0') && (buf[i] <= '9'))
  {
    result = result * 10U + (uint32_t)(buf[i] - '0');
    i++;
    digits++;
    if (digits > 10U)
    {
      return 0;
    }
  }
  if (digits == 0U)
  {
    return 0;
  }
  /* allow trailing CR/LF or spaces only, any other byte invalidates the frame */
  while (i < len)
  {
    if ((buf[i] != '\r') && (buf[i] != '\n') && (buf[i] != ' '))
    {
      return 0;
    }
    i++;
  }

  *value = result;
  return 1;
}

/* ---------------- time base ---------------- */
void ota_systick_tick_handler(void)
{
  ota_systick_overflow++;
}

static uint32_t ota_get_tick_us(void)
{
  uint32_t primask = __get_PRIMASK();
  uint32_t overflow;
  uint32_t val;
  uint32_t load;

  __disable_irq();
  overflow = ota_systick_overflow;
  val = SysTick->VAL;
  load = SysTick->LOAD;
  __set_PRIMASK(primask);

  return overflow * (load + 1U) + (load - val);
}

/* ---------------- flash ---------------- */
static uint8_t ota_flash_erase_app_area(void)
{
  uint32_t addr;

  flash_unlock();
  for (addr = OTA_APP_ADDR; addr < OTA_FLASH_END; addr += OTA_SECTOR_SIZE)
  {
    if (flash_sector_erase(addr) != FLASH_OPERATE_DONE)
    {
      flash_lock();
      return 0;
    }
  }
  flash_lock();
  return 1;
}

static uint8_t ota_flash_program_page(uint32_t addr, const uint8_t *data)
{
  uint32_t i;

  if ((addr < OTA_APP_ADDR) || ((addr + OTA_SECTOR_SIZE) > OTA_FLASH_END))
  {
    return 0;
  }

  flash_unlock();
  for (i = 0; i < OTA_SECTOR_SIZE; i += 4U)
  {
    uint32_t word = (uint32_t)data[i] |
                    ((uint32_t)data[i + 1U] << 8) |
                    ((uint32_t)data[i + 2U] << 16) |
                    ((uint32_t)data[i + 3U] << 24);

    if (flash_word_program(addr + i, word) != FLASH_OPERATE_DONE)
    {
      flash_lock();
      return 0;
    }
  }
  flash_lock();
  return 1;
}

/* ---------------- boot flag ---------------- */
static void ota_boot_flag_set(void)
{
  flash_unlock();
  if (flash_sector_erase(OTA_BOOT_FLAG_ADDR) == FLASH_OPERATE_DONE)
  {
    flash_word_program(OTA_BOOT_FLAG_ADDR, OTA_BOOT_FLAG_MAGIC);
  }
  flash_lock();
}

uint8_t ota_boot_flag_get(void)
{
  uint32_t magic;

  magic = *(volatile uint32_t *)OTA_BOOT_FLAG_ADDR;
  if (magic != OTA_BOOT_FLAG_MAGIC)
  {
    return 0U;
  }

  /* 读后擦除，避免每次复位都跳 APP */
  flash_unlock();
  flash_sector_erase(OTA_BOOT_FLAG_ADDR);
  flash_lock();
  return 1U;
}

/* ---------------- receive helpers ---------------- */
/* One complete frame delivered by DMA + USART IDLE. Telemetry frames are ignored. */
static void ota_process_frame(const uint8_t *buf, uint32_t len)
{
  if (ota_state == OTA_STATE_WAIT_PACKET)
  {
    /* Only a 20-byte binary frame is a valid OTA packet. */
    if (len == OTA_PACKET_SIZE)
    {
      /* 与上一包完全相同 = 超时应答造成的迟到重复帧，直接丢弃 */
      if ((ota_prev_valid != 0U) &&
          (memcmp(buf, ota_prev_packet, OTA_PACKET_SIZE) == 0))
      {
        return;
      }
      /* BREAK 5: 收到 20 字节包时停这里，看 buf[0..19] 和 ota_current_packet */
      memcpy(ota_packet, buf, OTA_PACKET_SIZE);
      ota_packet_ready = 1U;
      /* 立刻切换状态，丢弃本次请求周期内的迟到重复帧，避免错位 */
      ota_state = OTA_STATE_PROCESS;
    }
    return;
  }

  if (ota_state == OTA_STATE_IDLE)
  {
    uint32_t total = 0;

    /* BREAK 1: 空闲中断收到完整帧时停这里，看 len 和 buf[0..len-1] */
    if ((ota_parse_start_cmd(buf, len, &total) != 0U) &&
        (total > 0U) && (total <= OTA_MAX_PACKETS) &&
        ((((total * OTA_PAYLOAD_SIZE) + OTA_SECTOR_SIZE - 1U) /
          OTA_SECTOR_SIZE) * OTA_SECTOR_SIZE) <= OTA_APP_SIZE)
    {
      /* BREAK 2: 解析成功停这里，看 total 是否等于小程序发来的总包数 */
      ota_total_packets = total;
      ota_state = OTA_STATE_START;
    }
  }
}

void ota_uart_idle_handler(void)
{
  uint32_t len;

  /* 先停 DMA，防止处理期间新字节覆盖 ota_rx_buf */
  dma_channel_enable(DMA1_CHANNEL1, FALSE);

  /* DMA counts down, so the remaining count tells how many bytes this frame has. */
  len = OTA_RX_BUF_SIZE - (uint32_t)DMA1_CHANNEL1->dtcnt;
  if (len != 0U)
  {
    ota_process_frame(ota_rx_buf, len);
  }

  /* arm DMA for the next frame */
  DMA1_CHANNEL1->dtcnt = OTA_RX_BUF_SIZE;
  DMA1_CHANNEL1->maddr = (uint32_t)ota_rx_buf;
  dma_channel_enable(DMA1_CHANNEL1, TRUE);
}

static void ota_packet_failed(void)
{
  ota_retry_cnt++;
  if (ota_retry_cnt > OTA_MAX_RETRY)
  {
    ota_send_fail(ota_current_packet);
    ota_state = OTA_STATE_FAIL;
  }
  else
  {
    ota_state = OTA_STATE_REQUEST;
  }
}

static void ota_on_packet_received(void)
{
  uint8_t checksum = 0;
  uint32_t i;

  for (i = 0; i < OTA_PAYLOAD_SIZE; i++)
  {
    checksum = (uint8_t)(checksum + ota_packet[i]);
  }
  /* BREAK 6: 校验前停这里，看 checksum 与 ota_packet[19] 是否相等 */
  if (checksum != ota_packet[OTA_PACKET_SIZE - 1U])
  {
    /* bad packet: nothing is written, request the same packet again */
    ota_packet_failed();
    return;
  }

  /* 校验通过才记为上一包，重复帧判断以真正写入的包为基准 */
  memcpy(ota_prev_packet, ota_packet, OTA_PACKET_SIZE);
  ota_prev_valid = 1U;

  memcpy(ota_page_buf + ota_page_len, ota_packet, OTA_PAYLOAD_SIZE);
  ota_page_len += OTA_PAYLOAD_SIZE;

  /* A 19-byte packet may straddle a 1KB boundary: keep the overflow in the buffer. */
  while (ota_page_len >= OTA_SECTOR_SIZE)
  {
    if (ota_flash_program_page(ota_flash_addr, ota_page_buf) == 0U)
    {
      ota_send_fail(ota_current_packet);
      ota_state = OTA_STATE_FAIL;
      return;
    }
    ota_flash_addr += OTA_SECTOR_SIZE;
    ota_page_len -= OTA_SECTOR_SIZE;
    memmove(ota_page_buf, ota_page_buf + OTA_SECTOR_SIZE, ota_page_len);
  }

  ota_retry_cnt = 0;
  if (ota_current_packet >= ota_total_packets)
  {
    ota_state = OTA_STATE_FINISH;
  }
  else
  {
    ota_current_packet++;
    ota_state = OTA_STATE_REQUEST;
  }
}

/* ---------------- public API ---------------- */
void ota_init(void)
{
  /* DMA receives the whole frame; only the USART IDLE interrupt needs to run. */
  usart_interrupt_enable(USART1, USART_IDLE_INT, FALSE);
  dma_channel_enable(DMA1_CHANNEL1, FALSE);
  while (usart_flag_get(USART1, USART_RDBF_FLAG) != RESET)
  {
    (void)usart_data_receive(USART1);
  }

  wk_dma_channel_config(DMA1_CHANNEL1,
                        (uint32_t)&USART1->dt,
                        (uint32_t)ota_rx_buf,
                        OTA_RX_BUF_SIZE);
  usart_dma_receiver_enable(USART1, TRUE);
  dma_channel_enable(DMA1_CHANNEL1, TRUE);

  usart_interrupt_enable(USART1, USART_RDBF_INT, FALSE);
  usart_interrupt_enable(USART1, USART_IDLE_INT, TRUE);

  /* enable SysTick interrupt to count reloads; wk_delay_xx() only reads SysTick->VAL */
  SysTick->CTRL |= SysTick_CTRL_TICKINT_Msk;

  ota_state = OTA_STATE_IDLE;
  ota_packet_ready = 0U;
  ota_prev_valid = 0U;
  ota_total_packets = 0;
  ota_current_packet = 0;
  ota_retry_cnt = 0;
  ota_flash_addr = OTA_APP_ADDR;
  ota_page_len = 0;
  ota_upgrade_ok = 0U;
}

void ota_process(void)
{
  switch (ota_state)
  {
    case OTA_STATE_IDLE:
      /* 起始命令由串口空闲中断解析；其它帧（遥测数据）一律无效 */
      break;

    case OTA_STATE_START:
      /* BREAK 3: 单步执行完 ota_flash_erase_app_area()，看返回值是否为 1 */
      if (ota_flash_erase_app_area() == 0U)
      {
        ota_send_fail(0U);
        ota_state = OTA_STATE_FAIL;
        break;
      }
      ota_page_len = 0;
      ota_flash_addr = OTA_APP_ADDR;
      ota_current_packet = 1U;
      ota_retry_cnt = 0;
      ota_state = OTA_STATE_REQUEST;
      break;

    case OTA_STATE_REQUEST:
      /* 彻底丢弃上一个请求周期可能残留的任何帧（含迟到的重复包） */
      dma_channel_enable(DMA1_CHANNEL1, FALSE);
      memset(ota_rx_buf, 0, OTA_RX_BUF_SIZE);
      DMA1_CHANNEL1->dtcnt = OTA_RX_BUF_SIZE;
      DMA1_CHANNEL1->maddr = (uint32_t)ota_rx_buf;
      dma_channel_enable(DMA1_CHANNEL1, TRUE);
      ota_packet_ready = 0U;
      ota_request_tick = ota_get_tick_us();
      ota_state = OTA_STATE_WAIT_PACKET;
      /* BREAK 4: 发请求前停这里，看 ota_current_packet 是否为 1；再进 ota_uart_putc 看 TDBE 会不会卡死 */
      ota_send_request(ota_current_packet);
      break;

    case OTA_STATE_WAIT_PACKET:
      if ((ota_get_tick_us() - ota_request_tick) >= (OTA_TIMEOUT_MS * 1000UL))
      {
        ota_packet_failed();
      }
      break;

    case OTA_STATE_PROCESS:
      /* 一帧已被锁定，这里才处理；期间到来的迟到帧会被丢弃 */
      ota_packet_ready = 0U;
      ota_on_packet_received();
      break;

    case OTA_STATE_FINISH:
      if (ota_page_len != 0U)
      {
        /* last packet: pad with 0xFF and write the final 1KB page */
        memset(ota_page_buf + ota_page_len, 0xFF, OTA_SECTOR_SIZE - ota_page_len);
        if (ota_flash_program_page(ota_flash_addr, ota_page_buf) == 0U)
        {
          ota_send_fail(ota_current_packet);
          ota_state = OTA_STATE_FAIL;
          break;
        }
        ota_page_len = 0;
      }
      ota_upgrade_ok = 1U;
      ota_send_str("AT+OTA=OK" OTA_LINE_END);
      ota_state = OTA_STATE_DONE;

      /* 写完标志后硬件复位，Boot 启动时在干净的复位状态下跳 APP。
         直接软件跳转会残留外设/流水线状态，可能导致 APP 花屏。 */
      wk_delay_ms(20);
      ota_boot_flag_set();
      NVIC_SystemReset();
      break;

    case OTA_STATE_DONE:
    case OTA_STATE_FAIL:
    default:
      break;
  }
}
