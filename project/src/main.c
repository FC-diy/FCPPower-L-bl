/* add user code begin Header */
/**
  **************************************************************************
  * @file     main.c
  * @brief    main program
  **************************************************************************
  *
  * Copyright (c) 2025, Artery Technology, All rights reserved.
  * SPDX-License-Identifier: BSD-3-Clause
  *
  **************************************************************************
  */
/* add user code end Header */

/* Includes ------------------------------------------------------------------*/
#include "at32f415_wk_config.h"
#include "wk_debug.h"
#include "wk_usart.h"
#include "wk_dma.h"
#include "wk_gpio.h"
#include "wk_system.h"

/* private includes ----------------------------------------------------------*/
/* add user code begin private includes */
#include "ota.h"
/* add user code end private includes */

/* private typedef -----------------------------------------------------------*/
/* add user code begin private typedef */

/* add user code end private typedef */

/* private define ------------------------------------------------------------*/
/* add user code begin private define */

/* add user code end private define */

/* private macro -------------------------------------------------------------*/
/* add user code begin private macro */

/* add user code end private macro */

/* private variables ---------------------------------------------------------*/
/* add user code begin private variables */

/* add user code end private variables */

/* private function prototypes --------------------------------------------*/
/* add user code begin function prototypes */

/* add user code end function prototypes */

/* private user code ---------------------------------------------------------*/
/* add user code begin 0 */
#define APP_ADDR (0x08000000UL + (16UL * 1024UL))  // boot占16KB

typedef void (*app_entry)(void);

void bootloader_jump_to_app(void)
{
    uint32_t sp = *(volatile uint32_t *)APP_ADDR;
    app_entry app_reset = (app_entry)(*(volatile uint32_t *)(APP_ADDR + 4));

    // 安全检查：栈指针必须在SRAM范围内，AT32F415 SRAM 0x20000000起
    if (sp < 0x20000000 || sp > 0x20008000)
    {
        // 栈非法，不跳转
        while(1);
    }

    // ========== 跳转前关键清理 ==========
    // 1. 关闭SysTick
    SysTick->CTRL = 0;
    SysTick->LOAD = 0;
    SysTick->VAL  = 0;

    // 2. 关闭所有NVIC中断，清除挂起位
    NVIC->ICER[0] = 0xFFFFFFFF;
    NVIC->ICPR[0] = 0xFFFFFFFF;
    NVIC->ICER[1] = 0xFFFFFFFF;
    NVIC->ICPR[1] = 0xFFFFFFFF;

    // 3. 关闭boot中打开的外设
    usart_reset(USART1);
    dma_channel_enable(DMA1_CHANNEL1, FALSE);

    // 4. 把向量表切到APP（APP工程的VECT_TAB_OFFSET也必须为0x4000）
    SCB->VTOR = APP_ADDR;

    // 5. 确认复位向量指向 APP 区，否则说明 APP 固件链接基址不对
    if ((uint32_t)app_reset < APP_ADDR || (uint32_t)app_reset >= 0x08020000UL)
    {
        while(1);
    }

    // 6. 恢复全局中断：PRIMASK 不会因软件跳转自动清零，
    //    如果留着 __disable_irq() 的状态，APP 里所有中断都会被屏蔽
   // __enable_irq();

    // 7. 同步内核流水线和内存访问，确保刚写入的 APP 指令/向量可见
    __DSB();
    __ISB();

    // 8. 切换主栈指针，然后重新从 Flash 取复位向量跳转
    //    （切换 MSP 后局部变量已不在原栈上，重新取向量更稳妥）
    __set_MSP(sp);
    ((app_entry)(*(volatile uint32_t *)(APP_ADDR + 4)))();

    // 理论不会跑到这里
    while(1);
}

//void ble_init(void)
//{
//    

//	    gpio_bits_reset(PWRC_GPIO_PORT, PWRC_PIN);
//    wk_delay_ms(10);                 /* wait for BLE module power-up */
//    usart_init(USART1, 9600, USART_DATA_8BITS, USART_STOP_1_BIT);
//    ota_uart_puts("AT+BAUD8\r\n");
//    wk_delay_ms(10);
//    usart_init(USART1, 115200, USART_DATA_8BITS, USART_STOP_1_BIT);
//    wk_delay_ms(5);

//    ota_uart_puts("AT\r\n");
//    wk_delay_ms(5);
//    
//    ota_uart_puts("AT\r\n");
//    wk_delay_ms(5);
//    ota_uart_puts("AT+NAMEFCPower-OTA\r\n");
//    wk_delay_ms(10);
//    ota_uart_puts("AT+POWR8\r\n");
//    wk_delay_ms(10);
//    //ota_uart_puts("AT+RESET\r\n");


//    
//    wk_delay_ms(10);
//    gpio_bits_set(PWRC_GPIO_PORT, PWRC_PIN);


//    
//    // 初始化蓝牙数据发送模块
//    //ble_data_sender_init();

//}
void ble_init(void)
{
    

	    gpio_bits_reset(PWRC_GPIO_PORT, PWRC_PIN);
    wk_delay_ms(10);                 /* wait for BLE module power-up */
    usart_init(USART1, 9600, USART_DATA_8BITS, USART_STOP_1_BIT);
	    printf("AT\r\n");
    wk_delay_ms(5);
    printf("AT+BAUD8\r\n");
    wk_delay_ms(10);
    usart_init(USART1, 115200, USART_DATA_8BITS, USART_STOP_1_BIT);
    wk_delay_ms(5);

    printf("AT\r\n");
    wk_delay_ms(5);
    
    printf("AT\r\n");
    wk_delay_ms(5);
    printf("AT+NAMEFCPower-OTA\r\n");
    wk_delay_ms(10);
    printf("AT+POWR8\r\n");
    wk_delay_ms(10);
    printf("AT+RESET\r\n");


    
    wk_delay_ms(10);
    gpio_bits_set(PWRC_GPIO_PORT, PWRC_PIN);


    
    // 初始化蓝牙数据发送模块
    //ble_data_sender_init();

}
/* add user code end 0 */

/**
  * @brief main function.
  * @param  none
  * @retval none
  */
int main(void)
{
  /* add user code begin 1 */

  /* add user code end 1 */

  /* system clock config. */
  wk_system_clock_config();

  /* config periph clock. */
  wk_periph_clock_config();

  /* init debug function. */
  wk_debug_config();

  /* nvic config. */
  wk_nvic_config();

  /* timebase config for
     void wk_delay_us(uint32_t delay);
     void wk_delay_ms(uint32_t delay); */
  wk_timebase_init();

  /* init gpio function. */
  wk_gpio_config();

  /* init dma1 channel1 */
  wk_dma1_channel1_init();
  /* config dma channel transfer parameter */
  /* user need to modify define values DMAx_CHANNELy_XXX_BASE_ADDR 
     and DMAx_CHANNELy_BUFFER_SIZE in at32xxx_wk_config.h */
  wk_dma_channel_config(DMA1_CHANNEL1, 
                        (uint32_t)&USART1->dt, 
                        DMA1_CHANNEL1_MEMORY_BASE_ADDR, 
                        DMA1_CHANNEL1_BUFFER_SIZE);
  dma_channel_enable(DMA1_CHANNEL1, TRUE);

  /* init usart1 function. */
  wk_usart1_init();
wk_delay_ms(1000);
  /* add user code begin 2 */
/* 上次升级成功后已经硬件复位；按键没按才跳 APP，按住按键仍可重新升级 */
//if((gpio_input_data_bit_read(EC11E_GPIO_PORT,EC11E_PIN) != 0) &&
//   (ota_boot_flag_get() != 0U))
//{
//  bootloader_jump_to_app();
//}

if(gpio_input_data_bit_read(EC11E_GPIO_PORT,EC11E_PIN))
{
  wk_delay_ms(10);
	if(gpio_input_data_bit_read(EC11E_GPIO_PORT,EC11E_PIN))
	{
	   bootloader_jump_to_app();//跳转到APP    
	}
}
ble_init();
wk_delay_ms(100);
  /* BREAK 0: 必须执行到这里才说明程序留在 Bootloader 跑 OTA；没到就是跳去 APP 了 */
  ota_init();
  /* add user code end 2 */

  while(1)
  {
    /* add user code begin 3 */
    ota_process();
    /* add user code end 3 */
  }
}

  /* add user code begin 4 */

  /* add user code end 4 */
